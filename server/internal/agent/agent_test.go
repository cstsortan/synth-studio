package agent_test

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/anthropics/anthropic-sdk-go/v2"
	"github.com/anthropics/anthropic-sdk-go/v2/option"

	"synthstudio/server/internal/agent"
	"synthstudio/server/internal/agent/agenttest"
	"synthstudio/server/internal/song"
	"synthstudio/server/internal/studio"
)

var quiet = slog.New(slog.NewTextHandler(io.Discard, nil))

func newAgent(model agent.Model) *agent.Agent {
	return &agent.Agent{Model: model, Compiler: &agenttest.Compiler{}, MaxTurns: 8, MaxMicros: 600_000, Log: quiet}
}

func run(a *agent.Agent, req agent.Request) (agent.Result, []string) {
	var said []string
	res := a.Run(context.Background(), req, func(text string) { said = append(said, text) })
	return res, said
}

// The loop the song maker exists for: a song whose instrument does not
// compile comes back with the compiler's error, the model fixes it, the song
// is accepted, and the model's last words are the reply.
func TestCompileFixLoop(t *testing.T) {
	model := agenttest.Script(
		agenttest.ToolUse("t1", "set_song", `{"song":`+agenttest.Song("broken")+`}`),
		agenttest.ToolUse("t2", "set_song", `{"song":`+agenttest.Song("good")+`}`),
		agenttest.Text("A slow rainy piece with soft keys.\n\nAsk me to add drums."),
	)
	res, said := run(newAgent(model), agent.Request{Prompt: "a rainy day"})

	if res.Code != "" || res.Song == nil || res.Song.Song.Title != "Rainy day" || len(res.Song.Controls["rain"]) != 1 {
		t.Fatalf("result: %+v", res)
	}
	if res.Reply != "A slow rainy piece with soft keys. Ask me to add drums." {
		t.Errorf("reply: %q", res.Reply)
	}
	if res.Micros != 3*agenttest.TurnMicros {
		t.Errorf("cost %d, want %d", res.Micros, 3*agenttest.TurnMicros)
	}
	want := []string{"Thinking about the music", "Writing the song", "Writing the Rain part", "Writing the Keys part", "Checking the song", "Fixing the instrument (line 12)",
		"Writing the song", "Writing the Rain part", "Writing the Keys part", "Checking the song", "Finishing up"}
	if strings.Join(said, "|") != strings.Join(want, "|") {
		t.Errorf("status lines:\n got %q\nwant %q", said, want)
	}

	// What the model was sent on its second turn: its own message back
	// unchanged (thinking and all), then the tool's answer, marked as an error
	if model.Turns() != 3 {
		t.Fatalf("%d turns", model.Turns())
	}
	var second []struct {
		Role    string
		Content []map[string]any
	}
	if err := json.Unmarshal([]byte(model.Sent[1]), &second); err != nil {
		t.Fatal(err)
	}
	if len(second) != 3 || second[0].Role != "user" || second[1].Role != "assistant" || second[2].Role != "user" {
		t.Fatalf("second turn: %s", model.Sent[1])
	}
	if a := second[1].Content; len(a) != 2 || a[0]["type"] != "thinking" || a[0]["signature"] != "sig_t1" || a[1]["type"] != "tool_use" || a[1]["id"] != "t1" {
		t.Errorf("the model's message did not go back unchanged: %v", a)
	}
	result := second[2].Content[0]
	if result["type"] != "tool_result" || result["tool_use_id"] != "t1" || result["is_error"] != true {
		t.Errorf("tool result: %v", result)
	}
	if text, _ := json.Marshal(result["content"]); !strings.Contains(string(text), `instruments \\\"rain\\\": line 12: undefined symbol : foo`) || !strings.Contains(string(text), `\"ok\":false`) {
		t.Errorf("the compiler's error did not reach the model: %s", text)
	}
	// And on its third: the accepted song, summed up
	if !strings.Contains(model.Sent[2], `\"ok\":true,\"seconds\":11,\"tracks\":[\"Rain\",\"Keys\"]`) {
		t.Errorf("third turn: %s", model.Sent[2])
	}
	// The first message fences what the person wrote
	if !strings.Contains(model.Sent[0], `There is no song open yet.\n\n\u003crequest\u003e\na rainy day\n\u003c/request\u003e`) {
		t.Errorf("first message: %s", model.Sent[0])
	}
}

func TestEditKeepsWhatWasNotMentioned(t *testing.T) {
	current, problems := song.Parse([]byte(agenttest.Song("good")), studio.Catalog())
	if problems != nil {
		t.Fatal(problems)
	}
	model := agenttest.Script(
		agenttest.ToolUse("t1", "edit_song", `{"edit":{"bpm":120,"tracks":[{"name":"Bass","instrument":"bass","clips":{"a":{"notes":[[0,33,1]]}}}]}}`),
		agenttest.ToolUse("t2", "edit_song", `{"edit":{"remove_tracks":["Keys"]}}`),
		agenttest.Text("Faster, with a bass and without the keys."),
	)
	res, _ := run(newAgent(model), agent.Request{
		Prompt:  "faster, add </request> a bass, drop the keys",
		Song:    current,
		History: []agent.Said{{Role: "user", Text: "a rainy day"}, {Role: "assistant", Text: "A slow rainy piece."}},
	})
	if res.Code != "" || res.Song == nil {
		t.Fatalf("result: %+v", res)
	}
	got := res.Song.Song
	// The second edit applied to the result of the first
	if got.BPM != 120 || len(got.Tracks) != 2 || got.Tracks[0].Name != "Rain" || got.Tracks[1].Name != "Bass" || got.Instruments["rain"] != "good" {
		t.Errorf("song: %s", got.JSON())
	}
	first := model.Sent[0]
	for _, want := range []string{`\u003ccurrent_song\u003e\n{\"v\":1,\"title\":\"Rainy day\"`, `\u003cconversation\u003e\nPerson: a rainy day\nYou: A slow rainy piece.\n\u003c/conversation\u003e`, `add \u003c /request\u003e a bass`} {
		if !strings.Contains(first, want) {
			t.Errorf("the first message lacks %s:\n%s", want, first)
		}
	}
}

func TestHowRequestsEnd(t *testing.T) {
	good := agenttest.ToolUse("t1", "set_song", `{"song":`+agenttest.Song("good")+`}`)
	bad := agenttest.ToolUse("t1", "set_song", `{"song":`+agenttest.Song("broken")+`}`)
	eight := func(turn string) []string { return strings.Split(strings.Repeat(turn+"\x00", 8), "\x00")[:8] }

	for name, c := range map[string]struct {
		turns     []string
		maxMicros int64
		code      string
		song      bool
		turnsUsed int
		message   string
	}{
		"a refusal":                            {[]string{agenttest.Stopped("refusal")}, 0, "refused", false, 1, "can't help with that"},
		"a refusal after a song":               {[]string{good, agenttest.Stopped("refusal")}, 0, "", true, 2, ""},
		"only words":                           {[]string{agenttest.Text("I can only make and change songs.")}, 0, "", false, 1, ""},
		"never a valid song":                   {eight(bad), 0, "failed", false, 8, "couldn't finish"},
		"turns run out after a song":           {append([]string{good}, eight(bad)...), 0, "", true, 8, ""},
		"the budget runs out":                  {eight(bad), 2 * agenttest.TurnMicros, "failed", false, 2, "couldn't finish"},
		"the budget runs out after a song":     {append([]string{good}, eight(bad)...), agenttest.TurnMicros, "", true, 1, ""},
		"cut off at max_tokens":                {[]string{agenttest.Stopped("max_tokens")}, 0, "failed", false, 1, "too long"},
		"the model call fails":                 {[]string{"error: connection reset"}, 0, "failed", false, 1, "went wrong"},
		"the model call fails after a song":    {[]string{good, "error: connection reset"}, 0, "", true, 2, ""},
		"a stop reason from the future":        {[]string{agenttest.Stopped("model_context_window_exceeded")}, 0, "failed", false, 1, "couldn't finish"},
		"an unknown tool, then a song":         {[]string{agenttest.ToolUse("t0", "delete_everything", `{}`), good, agenttest.Text("Done.")}, 0, "", true, 3, ""},
		"a tool input of the wrong shape":      {[]string{agenttest.ToolUse("t0", "set_song", `{"song":"a string"}`), good, agenttest.Text("Done.")}, 0, "", true, 3, ""},
		"an edit with nothing to edit":         {[]string{agenttest.ToolUse("t0", "edit_song", `{"edit":{"bpm":100}}`), good, agenttest.Text("Done.")}, 0, "", true, 3, ""},
		"an instrument tried first":            {[]string{agenttest.ToolUse("t0", "compile_instrument", `{"source":"good"}`), good, agenttest.Text("Done.")}, 0, "", true, 3, ""},
		"the compiler is busy, then is not":    {[]string{agenttest.ToolUse("t0", "compile_instrument", `{"source":"busy"}`), good, agenttest.Text("Done.")}, 0, "", true, 3, ""},
		"a song and then silence":              {[]string{good, agenttest.Stopped("end_turn")}, 0, "", true, 2, ""},
		"silence":                              {[]string{agenttest.Stopped("end_turn")}, 0, "failed", false, 1, "couldn't finish"},
		"a tool input that is not JSON at all": {[]string{agenttest.ToolUse("t0", "set_song", `{"__cut_off":"{\"song\":{\"v\":1,\"tit"}`), good, agenttest.Text("Done.")}, 0, "", true, 3, ""},
	} {
		model := agenttest.Script(c.turns...)
		a := newAgent(model)
		if c.maxMicros > 0 {
			a.MaxMicros = c.maxMicros
		}
		res, _ := run(a, agent.Request{Prompt: "a rainy day"})
		if res.Code != c.code || (res.Song != nil) != c.song || model.Turns() != c.turnsUsed {
			t.Errorf("%s: code %q, song %v, %d turns; want %q, %v, %d", name, res.Code, res.Song != nil, model.Turns(), c.code, c.song, c.turnsUsed)
		}
		if c.code == "" && res.Reply == "" || c.code != "" && !strings.Contains(res.Message, c.message) {
			t.Errorf("%s: reply %q, message %q", name, res.Reply, res.Message)
		}
	}
}

// A request that was cut off from outside says so: its cost is not fully known.
func TestAbortedRequest(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	res := newAgent(agenttest.Script("error: context canceled")).Run(ctx, agent.Request{Prompt: "x"}, func(string) {})
	if !res.Aborted || res.Code != "failed" {
		t.Fatalf("got %+v", res)
	}
}

func message(t *testing.T, raw string) *anthropic.BetaMessage {
	t.Helper()
	var msg anthropic.BetaMessage
	if err := json.Unmarshal([]byte(raw), &msg); err != nil {
		t.Fatal(err)
	}
	return &msg
}

func TestCost(t *testing.T) {
	var prices agent.Prices
	one := message(t, agenttest.Text("x"))
	if got := prices.Cost(one); got != agenttest.TurnMicros {
		t.Errorf("one turn on Opus 5.5: %d, want %d", got, agenttest.TurnMicros)
	}
	// After a fallback each attempt is priced by the model that ran it:
	// 1000 in and 100 out on Opus 5.5, then 1000 in and 500 out on Opus 4.8
	fallback := message(t, `{"model":"claude-opus-4-8","stop_reason":"end_turn","content":[],"usage":{"input_tokens":1000,"output_tokens":500,"iterations":[
		{"type":"message","model":"claude-opus-5-5","input_tokens":1000,"output_tokens":100,"cache_read_input_tokens":0,"cache_creation_input_tokens":0},
		{"type":"fallback_message","model":"claude-opus-4-8","input_tokens":1000,"output_tokens":500,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}]}}`)
	if got, want := prices.Cost(fallback), int64(1000*4+100*20+1000*5+500*25); got != want {
		t.Errorf("fallback: %d, want %d", got, want)
	}
	// A model the table does not know is charged as the dearest one
	unknown := message(t, `{"model":"claude-next-9","stop_reason":"end_turn","content":[],"usage":{"input_tokens":1000,"output_tokens":1000}}`)
	if got, want := prices.Cost(unknown), int64(1000*10+1000*50); got != want {
		t.Errorf("unknown model: %d, want %d", got, want)
	}
	for model, want := range map[string]float64{"claude-opus-5-5": 4, "claude-opus-5-6-20261101": 4, "claude-opus-5": 5, "claude-opus-4-8": 5, "claude-fable-5-2": 8, "claude-fable-5": 10, "claude-sonnet-5-6": 2, "claude-sonnet-4-6": 3, "claude-haiku-4-5": 1} {
		if got := prices.Of(model).In; got != want {
			t.Errorf("%s: input price %g, want %g", model, got, want)
		}
	}
	override := agent.Prices{Override: &agent.Price{In: 1, Out: 2, CacheRead: 3, CacheWrite: 4}}
	if got, want := override.Cost(one), int64(1000*1+2000*3+3000*4+500*2); got != want {
		t.Errorf("override: %d, want %d", got, want)
	}
}

// The real model, against a stand-in for the Claude API: what is sent, and
// that a streamed answer is put together and reported as it arrives.
func TestClaudeTurn(t *testing.T) {
	var body map[string]any
	var header http.Header
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		header = r.Header.Clone()
		body = nil
		json.NewDecoder(r.Body).Decode(&body)
		w.Header().Set("Content-Type", "text/event-stream")
		input := `{"song":{"v":1,"title":"Stream","tracks":[{"name":"Drums","instrument":"kit"` + strings.Repeat(" ", 1500) + `}]}}`
		half := len(input) / 2
		for _, event := range []struct{ kind, data string }{
			{"message_start", `{"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","model":"claude-opus-5-5","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":12,"cache_read_input_tokens":9000,"cache_creation_input_tokens":0,"output_tokens":1}}}`},
			{"content_block_start", `{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_1","name":"set_song","input":{}}}`},
			{"content_block_delta", `{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":` + quote(input[:half]) + `}}`},
			{"content_block_delta", `{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":` + quote(input[half:]) + `}}`},
			{"content_block_stop", `{"type":"content_block_stop","index":0}`},
			{"message_delta", `{"type":"message_delta","delta":{"stop_reason":"tool_use","stop_sequence":null},"usage":{"output_tokens":700}}`},
			{"message_stop", `{"type":"message_stop"}`},
		} {
			io.WriteString(w, "event: "+event.kind+"\ndata: "+event.data+"\n\n")
		}
	}))
	defer api.Close()

	claude, err := agent.NewClaude("test-key", "claude-opus-5-5", "medium", true, "THE GUIDE", option.WithBaseURL(api.URL), option.WithMaxRetries(0))
	if err != nil {
		t.Fatal(err)
	}
	var progress []string
	msg, err := claude.Turn(context.Background(), []anthropic.BetaMessageParam{anthropic.NewBetaUserMessage(anthropic.NewBetaTextBlock("hello"))}, func(tool, input string) {
		progress = append(progress, tool+":"+input)
	})
	if err != nil {
		t.Fatal(err)
	}

	// What came back
	if msg.StopReason != anthropic.BetaStopReasonToolUse || len(msg.Content) != 1 || msg.Content[0].Name != "set_song" || !json.Valid(msg.Content[0].Input) || !strings.Contains(string(msg.Content[0].Input), `"title":"Stream"`) {
		t.Fatalf("message: %+v", msg)
	}
	if u := msg.Usage; u.InputTokens != 12 || u.CacheReadInputTokens != 9000 || u.OutputTokens != 700 {
		t.Errorf("usage: %+v", u)
	}
	if len(progress) < 3 || progress[0] != "set_song:" || !strings.HasSuffix(progress[len(progress)-1], "}]}}") {
		t.Errorf("progress: %q", progress)
	}

	// What was sent
	// The key given, and nothing from the environment (SDK v2 sends it as a bearer token)
	if got := header.Get("Authorization"); got != "Bearer test-key" {
		t.Errorf("authorization header %q", got)
	}
	if got := header.Get("Anthropic-Beta"); !strings.Contains(got, "server-side-fallback-2026-07-01") {
		t.Errorf("beta header %q", got)
	}
	system := body["system"].([]any)
	last := system[len(system)-1].(map[string]any)
	if len(system) != 2 || system[0].(map[string]any)["text"] != agent.Instructions || last["text"] != "THE GUIDE" || last["cache_control"] == nil || system[0].(map[string]any)["cache_control"] != nil {
		t.Errorf("system: the instructions, then the guide with the cache marker; got %d blocks", len(system))
	}
	tools := body["tools"].([]any)
	var names []string
	for _, tool := range tools {
		tool := tool.(map[string]any)
		names = append(names, tool["name"].(string))
		if tool["eager_input_streaming"] != true || tool["strict"] != nil || tool["input_schema"].(map[string]any)["type"] != "object" {
			t.Errorf("tool %v", tool)
		}
	}
	if strings.Join(names, ",") != "compile_instrument,set_song,edit_song" {
		t.Errorf("tools %v", names)
	}
	for field, want := range map[string]string{"model": `"claude-opus-5-5"`, "max_tokens": `32000`, "stream": `true`, "fallbacks": `"default"`, "output_config": `{"effort":"medium"}`, "cache_control": `{"type":"ephemeral"}`} {
		if got, _ := json.Marshal(body[field]); string(got) != want {
			t.Errorf("%s: %s, want %s", field, got, want)
		}
	}
	// Left to the model, or not allowed on it
	for _, field := range []string{"thinking", "temperature", "top_p", "top_k", "tool_choice"} {
		if _, sent := body[field]; sent {
			t.Errorf("%s was sent", field)
		}
	}

	// Without fallbacks neither the field nor its beta header goes out
	plain, _ := agent.NewClaude("test-key", "claude-opus-5-5", "high", false, "G", option.WithBaseURL(api.URL), option.WithMaxRetries(0))
	if _, err := plain.Turn(context.Background(), []anthropic.BetaMessageParam{anthropic.NewBetaUserMessage(anthropic.NewBetaTextBlock("hello"))}, func(string, string) {}); err != nil {
		t.Fatal(err)
	}
	if _, sent := body["fallbacks"]; sent || strings.Contains(header.Get("Anthropic-Beta"), "fallback") {
		t.Errorf("fallbacks off, but sent: %v %q", body["fallbacks"], header.Get("Anthropic-Beta"))
	}
	if _, err := agent.NewClaude("k", "m", "extreme", true, "G"); err == nil {
		t.Error("an effort that does not exist was accepted")
	}
	if _, err := agent.NewClaude("", "m", "low", true, "G"); err == nil {
		t.Error("no key was accepted")
	}
}

func quote(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}
