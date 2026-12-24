package agent

import (
	"context"
	"fmt"

	"github.com/anthropics/anthropic-sdk-go/v2"
	"github.com/anthropics/anthropic-sdk-go/v2/option"
)

// maxTokens is the most one turn may write. A whole song with a few
// instruments is 5,000 to 20,000 tokens; thinking comes out of the same
// budget. The response is streamed, so a long one does not time out.
const maxTokens = 32000

// Claude is the real Model: the Messages API, streamed.
type Claude struct {
	client    anthropic.Client
	model     anthropic.Model
	effort    anthropic.BetaOutputConfigEffort
	fallbacks bool
	system    []anthropic.BetaTextBlockParam
	tools     []anthropic.BetaToolUnionParam
}

// NewClaude prepares the model. The key is passed in and never read from
// anywhere else, so that a developer's own Claude login on the machine is
// never used by accident. guide is the assembled song guide. opts are for
// tests, which point the client at a stand-in for the API.
//
// fallbacks asks the API to let another model answer when the first one
// declines a request ("fallbacks": "default", a beta). It is on by default;
// ANTHROPIC_FALLBACKS=off turns it off, for a model that does not have it.
func NewClaude(apiKey, model, effort string, fallbacks bool, guide string, opts ...option.RequestOption) (*Claude, error) {
	if apiKey == "" {
		return nil, fmt.Errorf("no API key")
	}
	c := &Claude{
		client:    anthropic.NewClient(append([]option.RequestOption{option.WithAPIKey(apiKey)}, opts...)...),
		model:     anthropic.Model(model),
		fallbacks: fallbacks,
	}
	switch effort {
	case "low", "medium", "high", "xhigh", "max":
		c.effort = anthropic.BetaOutputConfigEffort(effort)
	default:
		return nil, fmt.Errorf("ANTHROPIC_EFFORT must be low, medium, high, xhigh or max (got %q)", effort)
	}

	// Everything up to here is the same for every request, in the same order:
	// tools, then the instructions, then the guide. The marker on the last
	// block caches all of it, so a request pays full price only for what is
	// new in it. Nothing that changes (a date, a name, an id) may come before
	// the marker.
	c.system = []anthropic.BetaTextBlockParam{
		{Text: Instructions},
		{Text: guide, CacheControl: anthropic.NewBetaCacheControlEphemeralParam()},
	}
	c.tools = []anthropic.BetaToolUnionParam{
		tool(toolCompile, "Compile one Faust instrument with the real compiler and play a test note, without changing the song. Returns its name, its controls and the level of the test note, or the compiler's error with its line. Use it to try a sound you are unsure of; set_song and edit_song compile the song's instruments in the same way.",
			"source", "string", "The complete Faust source of the instrument, as described under \"Designing an instrument\" in the guide."),
		tool(toolSet, "Give the person a whole new song. It is checked against every rule of the guide and its instruments are compiled and test-played. On ok: true it is the song they hear. On ok: false nothing changed: fix every problem listed and call again.",
			"song", "object", "The complete song, in the format of the guide: v, title, bpm, key, sections, form, instruments, tracks."),
		tool(toolEdit, "Change the current song by sending only what changes, as under \"Changing a song\" in the guide. Checked like set_song. On ok: true the changed song is the one they hear. On ok: false nothing changed: fix every problem listed and call again.",
			"edit", "object", "Only what changes: any of title, bpm, key, form, sections, instruments, tracks, remove_tracks. A track or instrument given here replaces the one with the same name or id, or is added; those not mentioned stay as they are."),
	}
	return c, nil
}

// tool describes one tool with a single parameter.
//
// The input is not strict-schema-checked by the API: a song has objects
// whose keys are section names and control names, which a strict schema
// cannot describe, and our own validator answers with better words anyway.
// The input is streamed as it is written (eager), so the person waiting can
// be shown what is being made; the loop therefore validates every input
// itself and never runs a tool from a turn that was cut off.
func tool(name, description, param, kind, paramDescription string) anthropic.BetaToolUnionParam {
	return anthropic.BetaToolUnionParam{OfTool: &anthropic.BetaToolParam{
		Name:        name,
		Description: anthropic.String(description),
		InputSchema: anthropic.BetaToolInputSchemaParam{
			Properties: map[string]any{param: map[string]any{"type": kind, "description": paramDescription}},
			Required:   []string{param},
		},
		EagerInputStreaming: anthropic.Bool(true),
	}}
}

// Turn sends the conversation and reads the answer as it is written.
func (c *Claude) Turn(ctx context.Context, messages []anthropic.BetaMessageParam, progress func(tool, input string)) (*anthropic.BetaMessage, error) {
	params := anthropic.BetaMessageNewParams{
		Model:     c.model,
		MaxTokens: maxTokens,
		System:    c.system,
		Tools:     c.tools,
		Messages:  messages,
		// Thinking is left to the model (adaptive); how hard it tries is set
		// here and stays the same for every request, which the cache needs.
		OutputConfig: anthropic.BetaOutputConfigParam{Effort: c.effort},
		// Caches the conversation as it grows within one request: each turn
		// reads what the turn before wrote, without any marker being moved
		// (earlier messages must stay byte for byte as they were).
		CacheControl: anthropic.NewBetaCacheControlEphemeralParam(),
	}
	if c.fallbacks {
		params.Fallbacks = anthropic.BetaFallbacksParamOfDefault()
		params.Betas = []anthropic.AnthropicBeta{anthropic.AnthropicBetaServerSideFallback2026_07_01}
	}

	stream := c.client.Beta.Messages.NewStreaming(ctx, params)
	defer stream.Close()
	var msg anthropic.BetaMessage
	told := map[int64]int{} // per tool call: how much of its input progress has seen
	for stream.Next() {
		event := stream.Current()
		if err := msg.Accumulate(event); err != nil {
			return nil, err
		}
		switch event.Type {
		case "content_block_start":
			if event.ContentBlock.Type == "tool_use" {
				progress(event.ContentBlock.Name, "")
			}
		case "content_block_delta":
			// Every kilobyte or so is often enough to notice a new part
			if event.Delta.Type == "input_json_delta" && int(event.Index) < len(msg.Content) {
				block := msg.Content[event.Index]
				if len(block.Input)-told[event.Index] >= 1024 {
					told[event.Index] = len(block.Input)
					progress(block.Name, string(block.Input))
				}
			}
		case "content_block_stop":
			if int(event.Index) < len(msg.Content) && msg.Content[event.Index].Type == "tool_use" {
				progress(msg.Content[event.Index].Name, string(msg.Content[event.Index].Input))
			}
		}
	}
	if err := stream.Err(); err != nil {
		return nil, err
	}
	return &msg, nil
}
