// Package agent is the song maker: a Claude model that turns "a slow lo-fi
// beat with rain and a sad piano" into a song the studio can play, by
// calling three tools until the song passes every check.
//
// The loop is run here, by hand, and not by the SDK's tool runner, because
// every turn has to be weighed: what it cost, whether the budget for this
// request is used up, what to tell the person who is waiting. The model is
// behind a small interface (one turn in, one message out), so the loop is
// tested with a scripted model and no network.
package agent

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"regexp"
	"strings"

	"github.com/anthropics/anthropic-sdk-go/v2"

	"synthstudio/server/internal/faust"
	"synthstudio/server/internal/song"
	"synthstudio/server/internal/studio"
)

// Instructions is the fixed part of the system prompt. The guide follows it.
//
//go:embed prompt.md
var Instructions string

// The tools the model has. The order is fixed: tools are part of the cached
// prompt, and a different order would be a different prompt.
const (
	toolCompile = "compile_instrument"
	toolSet     = "set_song"
	toolEdit    = "edit_song"
)

// Model is one turn of the model: the conversation so far goes in, the
// model's whole message comes out. While the model is writing the input of a
// tool call, progress is called with the tool's name and the input written
// so far (JSON, cut off wherever the model is), so that the person waiting
// can be told what is being made. Claude is the real one.
type Model interface {
	Turn(ctx context.Context, messages []anthropic.BetaMessageParam, progress func(tool, input string)) (*anthropic.BetaMessage, error)
}

// Agent makes songs.
type Agent struct {
	Model    Model
	Compiler studio.Compiler
	// MaxTurns bounds how often the model is asked within one request.
	MaxTurns int
	// MaxMicros bounds what one request may cost, in millionths of a dollar.
	// It is looked at between turns, so a request can pass it by one turn.
	MaxMicros int64
	Prices    Prices
	Log       *slog.Logger
}

// Request is what a person asked for.
type Request struct {
	Prompt  string
	Song    *song.Song // the song they have open; nil when there is none
	History []Said     // earlier in this conversation, oldest first
}

// Said is one earlier message.
type Said struct {
	Role string // "user" or "assistant"
	Text string
}

// Result is how a request ended.
type Result struct {
	Song   *studio.Checked // the song that was made; nil when none was
	Reply  string          // what to tell the person
	Micros int64           // what the request cost, as far as is known
	// Code is "" when the request ended well (with or without a song),
	// "refused" when the model declined it, "failed" otherwise. Message is
	// then what to tell the person instead of Reply.
	Code    string
	Message string
	// Aborted: the request was cut off from outside (the person left, or
	// time ran out), so the last turn's cost is not known.
	Aborted bool
}

// Run makes or changes a song. status is called with short lines for the
// person who is waiting; it may be called many times and must not block.
func (a *Agent) Run(ctx context.Context, req Request, status func(string)) Result {
	r := &run{Agent: a, working: req.Song, status: status}
	messages := []anthropic.BetaMessageParam{anthropic.NewBetaUserMessage(anthropic.NewBetaTextBlock(firstMessage(req)))}
	r.say("Thinking about the music")

	for turn := 1; turn <= a.MaxTurns; turn++ {
		if r.micros >= a.MaxMicros {
			return r.stopped("the budget for one request is used up")
		}
		r.seen = map[string]bool{}
		msg, err := a.Model.Turn(ctx, messages, r.progress)
		if err != nil {
			return r.broken(ctx, err)
		}
		cost := a.Prices.Cost(msg)
		r.micros += cost
		u := msg.Usage
		a.Log.Info("model turn", "turn", turn, "model", string(msg.Model), "stop", string(msg.StopReason),
			"input", u.InputTokens, "cache_read", u.CacheReadInputTokens, "cache_write", u.CacheCreationInputTokens, "output", u.OutputTokens,
			"attempts", len(u.Iterations), "micros", cost, "request_micros", r.micros)

		switch msg.StopReason {
		case anthropic.BetaStopReasonToolUse:
			results, ok := r.tools(ctx, msg)
			if !ok {
				// A tool input that is not JSON cannot be sent back as part of the
				// conversation. The turn is dropped and the model is asked again.
				a.Log.Warn("model turn dropped: a tool input was not valid JSON", "turn", turn)
				r.say("Trying that again")
				break
			}
			// The model's message goes back exactly as it came, thinking included:
			// the API checks that earlier turns were not edited.
			messages = append(messages, assistantParam(msg), anthropic.NewBetaUserMessage(results...))
			if err := ctx.Err(); err != nil {
				return r.broken(ctx, err)
			}

		case anthropic.BetaStopReasonEndTurn, anthropic.BetaStopReasonStopSequence:
			reply := replyText(msg)
			if r.accepted != nil && reply == "" {
				reply = "Here is your song."
			}
			if reply == "" {
				return r.stopped("the model ended its turn with nothing to say")
			}
			return Result{Song: r.accepted, Reply: reply, Micros: r.micros}

		case anthropic.BetaStopReasonRefusal:
			if r.accepted != nil {
				return r.stopped("the model declined to go on")
			}
			return Result{Code: "refused", Message: "I can't help with that one. Ask me for a song, a beat or a sound and I'll get to work.", Micros: r.micros}

		case anthropic.BetaStopReasonMaxTokens:
			// Cut off mid-song: the tool input is incomplete and must not be run.
			if r.accepted == nil {
				return Result{Code: "failed", Message: "That song got too long to write in one go. Ask for a shorter one, or for fewer parts, and build it up from there.", Micros: r.micros}
			}
			return r.stopped("the model's output was cut off")

		default: // pause_turn, model_context_window_exceeded, server_timeout, compaction, schema_enforcement_failed
			return r.stopped("the model stopped with " + string(msg.StopReason))
		}
	}
	return r.stopped("the turns for one request are used up")
}

// run is one request in progress.
type run struct {
	*Agent
	working  *song.Song      // what edit_song changes: the open song, or the last accepted one
	accepted *studio.Checked // the last song a tool accepted in this request
	micros   int64
	status   func(string)
	last     string
	seen     map[string]bool // what this turn has already announced
}

func (r *run) say(text string) {
	if text != r.last {
		r.last = text
		r.status(text)
	}
}

// stopped ends a request the loop could not finish: with the last accepted
// song if there is one, else with a kind failure.
func (r *run) stopped(why string) Result {
	r.Log.Warn("song maker stopped early", "why", why, "has_song", r.accepted != nil, "request_micros", r.micros)
	if r.accepted != nil {
		return Result{Song: r.accepted, Reply: "Here is your song. I stopped a little early, so ask again if something is missing.", Micros: r.micros}
	}
	return Result{Code: "failed", Message: "I couldn't finish that song. Try again, or ask for something simpler to start from.", Micros: r.micros}
}

// broken ends a request whose model call failed.
func (r *run) broken(ctx context.Context, err error) Result {
	if ctx.Err() != nil {
		r.Log.Info("song maker request ended from outside", "err", ctx.Err(), "request_micros", r.micros)
		return Result{Code: "failed", Message: "That took too long and was stopped. Try again.", Micros: r.micros, Aborted: true}
	}
	message := "Something went wrong while writing the song. Try again in a moment."
	var apiErr *anthropic.Error
	if errors.As(err, &apiErr) {
		switch apiErr.StatusCode {
		case 429, 529:
			message = "The song maker is very busy right now. Try again in a minute."
		case 401, 403:
			// Ours to fix, not the visitor's: the key is wrong or lacks access to the model.
			r.Log.Error("the Claude API refused our key or model", "status", apiErr.StatusCode, "request_id", apiErr.RequestID)
			message = "The song maker is not available right now."
		}
		r.Log.Error("model call failed", "status", apiErr.StatusCode, "request_id", apiErr.RequestID, "err", err)
	} else {
		r.Log.Error("model call failed", "err", err)
	}
	if r.accepted != nil {
		return Result{Song: r.accepted, Reply: "Here is your song. I stopped a little early, so ask again if something is missing.", Micros: r.micros}
	}
	return Result{Code: "failed", Message: message, Micros: r.micros}
}

var (
	declaredName = regexp.MustCompile(`declare\s+name\s+\\"([^"\\]{1,40})\\"`)
	trackName    = regexp.MustCompile(`"name"\s*:\s*"([^"\\]{1,32})"\s*,\s*"instrument"`)
)

// progress turns the half-written input of a tool call into lines for the
// person waiting: which part is being written, which instrument is being built.
func (r *run) progress(tool, input string) {
	if input == "" {
		switch tool {
		case toolSet:
			r.say("Writing the song")
		case toolEdit:
			r.say("Changing the song")
		case toolCompile:
			r.say("Building a new instrument")
		}
		return
	}
	// In the order they were written, each announced once
	type found struct {
		at   int
		text string
	}
	var news []found
	for _, m := range declaredName.FindAllStringSubmatchIndex(input, -1) {
		news = append(news, found{m[0], "Building a new instrument: " + input[m[2]:m[3]]})
	}
	if tool != toolCompile {
		for _, m := range trackName.FindAllStringSubmatchIndex(input, -1) {
			news = append(news, found{m[0], "Writing the " + input[m[2]:m[3]] + " part"})
		}
	}
	for len(news) > 0 {
		first := 0
		for i := range news {
			if news[i].at < news[first].at {
				first = i
			}
		}
		if text := news[first].text; !r.seen[text] {
			r.seen[text] = true
			r.say(text)
		}
		news = append(news[:first], news[first+1:]...)
	}
}

var lineNumber = regexp.MustCompile(`\bline (\d+)`)

// tools runs the tool calls of one model message and returns their results,
// all to be sent back in one user message. ok is false when an input was not
// valid JSON (see Run).
func (r *run) tools(ctx context.Context, msg *anthropic.BetaMessage) (results []anthropic.BetaContentBlockParamUnion, ok bool) {
	// After a fallback to another model, only what came after the switch counts.
	from := lastFallback(msg) + 1
	for _, block := range msg.Content[from:] {
		if block.Type == "tool_use" && !json.Valid(block.Input) {
			return nil, false
		}
	}
	for _, block := range msg.Content[from:] {
		if block.Type != "tool_use" {
			continue
		}
		answer, failed := r.tool(ctx, block.Name, block.Input)
		text, _ := json.Marshal(answer)
		results = append(results, anthropic.NewBetaToolResultBlock(block.ID, string(text), failed))
	}
	if len(results) == 0 {
		// It said it would use a tool and used none: say so, and it will try again.
		results = append(results, anthropic.NewBetaTextBlock("No tool call arrived. Call set_song or edit_song with the music, or reply to the person."))
	}
	return results, true
}

// answer is what a tool says back to the model. Kept small: it is paid for
// on every later turn.
type answer struct {
	OK       bool            `json:"ok"`
	Seconds  float64         `json:"seconds,omitempty"`
	Tracks   []string        `json:"tracks,omitempty"`
	Name     string          `json:"name,omitempty"`
	Controls []faust.Control `json:"controls,omitempty"`
	Peak     float64         `json:"peak,omitempty"`
	Warnings []string        `json:"warnings,omitempty"`
	Problems []string        `json:"problems,omitempty"`
}

func (r *run) tool(ctx context.Context, name string, input json.RawMessage) (out answer, failed bool) {
	fail := func(problems ...string) (answer, bool) {
		fix := "Fixing the song"
		for _, p := range problems {
			if m := lineNumber.FindStringSubmatch(p); m != nil {
				fix = "Fixing the instrument (line " + m[1] + ")"
				break
			}
			if strings.HasPrefix(p, "instruments ") {
				fix = "Fixing the instrument"
			}
		}
		r.say(fix)
		return answer{Problems: problems}, true
	}
	// The API does not check these inputs against their schemas (they are
	// streamed as they are written), so each is checked here.
	var in struct {
		Source *string         `json:"source"`
		Song   json.RawMessage `json:"song"`
		Edit   json.RawMessage `json:"edit"`
	}
	if err := json.Unmarshal(input, &in); err != nil {
		return fail("the tool input must be a JSON object: " + err.Error())
	}

	var checked *studio.Checked
	var problems song.Problems
	var err error
	switch name {
	case toolCompile:
		if in.Source == nil {
			return fail(`compile_instrument takes {"source": "<the Faust source>"}`)
		}
		r.say("Testing the instrument")
		res, err := r.Compiler.Compile(ctx, *in.Source)
		if err != nil {
			return fail(busy(err))
		}
		if !res.OK {
			return fail(res.Problem())
		}
		return answer{OK: true, Name: res.Name, Controls: res.Controls, Peak: res.Peak, Warnings: res.Warnings}, false

	case toolSet:
		if !isObject(in.Song) {
			return fail(`set_song takes {"song": { ...the whole song... }}`)
		}
		r.say("Checking the song")
		checked, problems, err = studio.Check(ctx, r.Compiler, in.Song)

	case toolEdit:
		if !isObject(in.Edit) {
			return fail(`edit_song takes {"edit": { ...only what changes... }}`)
		}
		if r.working == nil {
			return fail("there is no song to edit yet: write one with set_song")
		}
		r.say("Checking the song")
		checked, problems, err = studio.Edit(ctx, r.Compiler, r.working, in.Edit)

	default:
		return fail(fmt.Sprintf("there is no tool %q; the tools are compile_instrument, set_song and edit_song", name))
	}
	if err != nil {
		return fail(busy(err))
	}
	if problems != nil {
		return fail(problems...)
	}
	r.accepted, r.working = checked, checked.Song
	r.say("Finishing up")
	tracks := make([]string, len(checked.Song.Tracks))
	for i, t := range checked.Song.Tracks {
		tracks[i] = t.Name
	}
	return answer{OK: true, Seconds: math.Round(checked.Song.Seconds()), Tracks: tracks, Warnings: checked.Warnings}, false
}

func busy(err error) string {
	if errors.Is(err, faust.ErrBusy) {
		return "the instrument compiler is busy; call the tool again with the same input"
	}
	return "the instrument could not be compiled right now; call the tool again with the same input"
}

func isObject(raw json.RawMessage) bool {
	return len(raw) > 0 && strings.HasPrefix(strings.TrimSpace(string(raw)), "{")
}

// lastFallback is the index of the last block that marks a switch to
// another model, or -1.
func lastFallback(msg *anthropic.BetaMessage) int {
	last := -1
	for i, block := range msg.Content {
		if block.Type == "fallback" {
			last = i
		}
	}
	return last
}

// assistantParam is the model's message as it goes back into the
// conversation: unchanged, except after a fallback. Then the thinking and
// the tool calls of the model that was replaced are left out (the new model
// cannot read the one and never saw results for the other), while the
// fallback block stays exactly where it was: the API validates by it.
func assistantParam(msg *anthropic.BetaMessage) anthropic.BetaMessageParam {
	p := msg.ToParam()
	last := lastFallback(msg)
	if last < 0 {
		return p
	}
	kept := make([]anthropic.BetaContentBlockParamUnion, 0, len(msg.Content))
	for i, block := range msg.Content {
		if i < last && block.Type != "text" && block.Type != "fallback" {
			continue
		}
		kept = append(kept, p.OfAssistant.Content[i])
	}
	p.OfAssistant.Content = kept
	return p
}

// replyText is what the model said to the person: its text, as one short
// plain paragraph.
func replyText(msg *anthropic.BetaMessage) string {
	var parts []string
	for _, block := range msg.Content[lastFallback(msg)+1:] {
		if block.Type == "text" {
			parts = append(parts, block.Text)
		}
	}
	text := strings.Join(strings.Fields(strings.Join(parts, " ")), " ")
	if r := []rune(text); len(r) > 600 {
		text = strings.TrimSpace(string(r[:600])) + "..."
	}
	return text
}

// firstMessage is the one user message a request starts with. Each request
// is a fresh conversation: the open song and what was said before are given
// as material, clearly fenced, and the instructions say that nothing inside
// the fences can change them.
func firstMessage(req Request) string {
	var b strings.Builder
	if req.Song != nil {
		// "<\/" is "</" to JSON, and cannot close the fence
		b.WriteString("<current_song>\n" + strings.ReplaceAll(string(req.Song.JSON()), "</", `<\/`) + "\n</current_song>\n\n")
	} else {
		b.WriteString("There is no song open yet.\n\n")
	}
	if len(req.History) > 0 {
		b.WriteString("<conversation>\n")
		for _, said := range req.History {
			who := "Person"
			if said.Role == "assistant" {
				who = "You"
			}
			b.WriteString(who + ": " + fenced(said.Text) + "\n")
		}
		b.WriteString("</conversation>\n\n")
	}
	b.WriteString("<request>\n" + fenced(req.Prompt) + "\n</request>")
	return b.String()
}

// fenced makes text unable to close the fence it is put in.
func fenced(text string) string { return strings.ReplaceAll(text, "</", "< /") }

// Price is what a model costs, in dollars per million tokens (which is
// millionths of a dollar per token).
type Price struct {
	In, Out, CacheRead, CacheWrite float64
}

// Prices says what each model costs. The table is from Anthropic's price
// list as of 2026-12-10. Cache writes are for the 5-minute cache this
// package uses (1.25 x input).
type Prices struct {
	// Override, when set, is used for every model (PRICE_*_PER_MTOK).
	Override *Price
}

// Most specific first: "claude-opus-5-5" must be found before "claude-opus-5".
var priceList = []struct {
	prefix string
	Price
}{
	{"claude-fable-5-2", Price{8, 40, 0.20, 10}},
	{"claude-mythos-5-2", Price{8, 40, 0.20, 10}},
	{"claude-fable-5-1", Price{10, 50, 0.25, 12.5}},
	{"claude-mythos-5-1", Price{10, 50, 0.25, 12.5}},
	{"claude-fable-5", Price{10, 50, 1, 12.5}},
	{"claude-mythos-5", Price{10, 50, 1, 12.5}},
	{"claude-opus-5-6", Price{4, 20, 0.20, 5}},
	{"claude-opus-5-5", Price{4, 20, 0.20, 5}},
	{"claude-opus-5", Price{5, 25, 0.5, 6.25}},
	{"claude-opus-4", Price{5, 25, 0.5, 6.25}},
	{"claude-sonnet-5-6", Price{2, 10, 0.10, 2.5}},
	{"claude-sonnet-5-5", Price{2, 10, 0.10, 2.5}},
	{"claude-sonnet-5", Price{2, 10, 0.2, 2.5}},
	{"claude-sonnet-4", Price{3, 15, 0.3, 3.75}},
	{"claude-haiku-5-5", Price{0.5, 2.5, 0.05, 0.625}}, // its price for long prompts; short ones cost a fifth
	{"claude-haiku-4-5", Price{1, 5, 0.1, 1.25}},
}

// dearest is charged for a model the table does not know: better to stop a
// little early than to overspend without noticing.
var dearest = Price{10, 50, 1, 12.5}

// Of is the price of a model.
func (p Prices) Of(model string) Price {
	if p.Override != nil {
		return *p.Override
	}
	for _, known := range priceList {
		if strings.HasPrefix(model, known.prefix) {
			return known.Price
		}
	}
	return dearest
}

func (p Prices) tokens(model string, in, cacheWrite, cacheRead, out int64) float64 {
	price := p.Of(model)
	return float64(in)*price.In + float64(cacheWrite)*price.CacheWrite + float64(cacheRead)*price.CacheRead + float64(out)*price.Out
}

// Cost is what one model message cost, in millionths of a dollar: fresh
// input, cache writes, cache reads and output, each at its own price.
//
// When another model stepped in (a fallback), usage.iterations lists every
// attempt with the model that ran it, and each is priced by that model. The
// top-level usage covers only the attempt that answered; the larger of the
// two readings is charged, so a response that lists no attempts is still
// paid for.
func (p Prices) Cost(msg *anthropic.BetaMessage) int64 {
	u := msg.Usage
	top := p.tokens(string(msg.Model), u.InputTokens, u.CacheCreationInputTokens, u.CacheReadInputTokens, u.OutputTokens)
	attempts := 0.0
	for _, it := range u.Iterations {
		model := string(it.Model)
		if model == "" {
			model = string(msg.Model)
		}
		attempts += p.tokens(model, it.InputTokens, it.CacheCreationInputTokens, it.CacheReadInputTokens, it.OutputTokens)
	}
	return int64(math.Ceil(math.Max(top, attempts)))
}
