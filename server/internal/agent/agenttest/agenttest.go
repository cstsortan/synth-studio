// Package agenttest is for tests of the song maker: a model that says what
// a script tells it to, and a compiler that knows two instruments. With
// them the whole loop runs without the Claude API and without Node.
package agenttest

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sync"

	"github.com/anthropics/anthropic-sdk-go/v2"

	"synthstudio/server/internal/faust"
)

// Model answers each turn with the next message of its script.
type Model struct {
	mu    sync.Mutex
	turns []string
	// Sent is what the model was sent, one entry per turn: the whole
	// conversation as the JSON the API would get.
	Sent []string
}

// Script makes a model that answers with these messages, in order. Each is
// the JSON of an API message (see ToolUse, Text and Stopped), or
// "error: ..." for a call that fails.
func Script(turns ...string) *Model { return &Model{turns: turns} }

func (m *Model) Turn(_ context.Context, messages []anthropic.BetaMessageParam, progress func(tool, input string)) (*anthropic.BetaMessage, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	sent, err := json.Marshal(messages)
	if err != nil {
		return nil, err
	}
	m.Sent = append(m.Sent, string(sent))
	if len(m.turns) == 0 {
		return nil, errors.New("the script has no more turns")
	}
	turn := m.turns[0]
	m.turns = m.turns[1:]
	if len(turn) > 6 && turn[:6] == "error:" {
		return nil, errors.New(turn[6:])
	}
	var msg anthropic.BetaMessage
	if err := json.Unmarshal([]byte(turn), &msg); err != nil {
		return nil, fmt.Errorf("script: %w", err)
	}
	for i, block := range msg.Content {
		if block.Type == "tool_use" {
			// {"__cut_off": "text"} stands for an input that arrived as that
			// text, which is not JSON: what a stream that broke off leaves.
			var cut struct {
				Text string `json:"__cut_off"`
			}
			if json.Unmarshal(block.Input, &cut) == nil && cut.Text != "" {
				msg.Content[i].Input = json.RawMessage(cut.Text)
				block = msg.Content[i]
			}
			// As the real model does while it writes a tool call
			progress(block.Name, "")
			progress(block.Name, string(block.Input))
		}
	}
	return &msg, nil
}

// Turns is how many turns the model was asked for.
func (m *Model) Turns() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.Sent)
}

// usage is what every scripted turn reports: 1,000 fresh input tokens,
// 2,000 read from the cache, 3,000 written to it and 500 of output.
const usage = `"usage":{"input_tokens":1000,"cache_read_input_tokens":2000,"cache_creation_input_tokens":3000,"output_tokens":500}`

// TurnMicros is what one scripted turn costs on claude-opus-5-5:
// 1000 x 4 + 2000 x 0.20 + 3000 x 5 + 500 x 20 millionths of a dollar.
const TurnMicros = 4000 + 400 + 15000 + 10000

// ToolUse is a model message that calls one tool. input is JSON.
func ToolUse(id, tool, input string) string {
	return `{"id":"msg_` + id + `","type":"message","role":"assistant","model":"claude-opus-5-5","stop_reason":"tool_use",` + usage + `,
		"content":[{"type":"thinking","thinking":"","signature":"sig_` + id + `"},{"type":"tool_use","id":"` + id + `","name":"` + tool + `","input":` + input + `}]}`
}

// Text is a model message that ends the turn with words for the person.
func Text(text string) string {
	quoted, _ := json.Marshal(text)
	return `{"id":"msg_text","type":"message","role":"assistant","model":"claude-opus-5-5","stop_reason":"end_turn",` + usage + `,"content":[{"type":"text","text":` + string(quoted) + `}]}`
}

// Stopped is a model message that ends for another reason, with no content.
func Stopped(reason string) string {
	return `{"id":"msg_stop","type":"message","role":"assistant","model":"claude-opus-5-5","stop_reason":"` + reason + `",` + usage + `,"content":[]}`
}

// Compiler knows two sources: "good" compiles to an instrument named Rain
// with the control rain/density, "busy" finds the compiler busy, and
// anything else has an undefined symbol on line 12.
type Compiler struct {
	mu    sync.Mutex
	Calls int
}

func (c *Compiler) Compile(_ context.Context, source string) (*faust.Result, error) {
	c.mu.Lock()
	c.Calls++
	c.mu.Unlock()
	switch source {
	case "good":
		return &faust.Result{OK: true, Name: "Rain", Peak: 0.2, Controls: []faust.Control{{Key: "rain/density", Address: "/Rain/rain/density", Max: 1, Init: 0.5, Step: 0.01}}}, nil
	case "busy":
		return nil, faust.ErrBusy
	}
	return &faust.Result{Error: "undefined symbol : foo", Line: 12}, nil
}

// Song is a small song with one instrument of its own, whose source is given.
func Song(source string) string {
	return `{"v":1,"title":"Rainy day","bpm":90,"sections":[{"name":"a","beats":8}],"form":["a","a"],"instruments":{"rain":"` + source + `"},
		"tracks":[{"name":"Rain","instrument":"rain","params":{"rain/density":0.5},"clips":{"a":{"notes":[[0,60,8]]}}},
		{"name":"Keys","instrument":"keys","clips":{"a":{"notes":[[0,57,2,80],[2,60,2,70]]}}}]}`
}
