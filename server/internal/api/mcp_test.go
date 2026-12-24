package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"synthstudio/server/internal/agent/agenttest"
	"synthstudio/server/internal/faust"
	"synthstudio/server/internal/store"
)

// connect serves s over real HTTP and connects an MCP client to it, the way
// Claude does. It also returns the address the server is at.
func connect(t *testing.T, s *Server) (*mcp.ClientSession, string) {
	t.Helper()
	web := httptest.NewServer(s.Handler())
	t.Cleanup(web.Close)
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	t.Cleanup(cancel)
	client := mcp.NewClient(&mcp.Implementation{Name: "test", Version: "1"}, nil)
	session, err := client.Connect(ctx, &mcp.StreamableClientTransport{Endpoint: web.URL + "/mcp"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { session.Close() })
	return session, web.URL
}

// origin is the "by" of a stored song, as GET /api/songs/{id} gives it.
func origin(t *testing.T, server, id string) any {
	t.Helper()
	resp, err := http.Get(server + "/api/songs/" + id)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var body map[string]any
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil || resp.StatusCode != 200 {
		t.Fatalf("GET /api/songs/%s: %d %v", id, resp.StatusCode, err)
	}
	return body["by"]
}

// tool calls a tool and returns its words, its structured answer, and
// whether it reported a problem.
func tool(t *testing.T, session *mcp.ClientSession, name string, arguments any) (text string, structured map[string]any, failed bool) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	result, err := session.CallTool(ctx, &mcp.CallToolParams{Name: name, Arguments: arguments})
	if err != nil {
		t.Fatalf("%s: %v", name, err)
	}
	var words []string
	for _, content := range result.Content {
		if c, ok := content.(*mcp.TextContent); ok {
			words = append(words, c.Text)
		}
	}
	if result.StructuredContent != nil {
		raw, _ := json.Marshal(result.StructuredContent)
		json.Unmarshal(raw, &structured)
	}
	return strings.Join(words, "\n"), structured, result.IsError
}

func object(t *testing.T, raw string) map[string]any {
	t.Helper()
	var v map[string]any
	if err := json.Unmarshal([]byte(raw), &v); err != nil {
		t.Fatal(err)
	}
	return v
}

func TestMCP(t *testing.T) {
	s, db, _ := newServer(t, map[string]string{"RATE_MCP_CREATE_PER_HOUR": "8"})
	session, server := connect(t, s)
	ctx := context.Background()

	hello := session.InitializeResult()
	if hello.ServerInfo.Name != "Synth studio" || !strings.Contains(hello.Instructions, "get_song_guide") {
		t.Errorf("hello: %+v", hello)
	}
	listed, err := session.ListTools(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, tool := range listed.Tools {
		names = append(names, tool.Name)
		if tool.Description == "" || tool.InputSchema == nil {
			t.Errorf("tool %s has no description or schema", tool.Name)
		}
	}
	if got := strings.Join(names, " "); got != "compile_instrument create_instrument create_song edit_song get_song get_song_guide" {
		t.Errorf("tools: %s", got)
	}

	// The guide, as a tool and as a resource
	guide, _, failed := tool(t, session, "get_song_guide", map[string]any{})
	if failed || !strings.Contains(guide, "## Bundled instruments") || !strings.Contains(guide, "## Example songs") {
		t.Errorf("guide: failed %v, %d characters", failed, len(guide))
	}
	resource, err := session.ReadResource(ctx, &mcp.ReadResourceParams{URI: "synth-studio://guide"})
	if err != nil || len(resource.Contents) != 1 || resource.Contents[0].Text != guide || resource.Contents[0].MIMEType != "text/markdown" {
		t.Errorf("resource: %v %+v", err, resource)
	}

	// A song with a broken instrument is not saved, and says what to fix
	text, _, failed := tool(t, session, "create_song", map[string]any{"song": object(t, agenttest.Song("broken"))})
	if !failed || !strings.Contains(text, `instruments "rain": line 12: undefined symbol : foo`) || !strings.Contains(text, "call create_song again") || len(db.songs) != 0 {
		t.Errorf("broken song: failed %v: %s", failed, text)
	}
	text, _, failed = tool(t, session, "create_song", map[string]any{"song": map[string]any{"v": 1, "title": "", "bpm": 900}})
	if !failed || strings.Count(text, "\n- ") < 3 {
		t.Errorf("the problems were not all listed: %s", text)
	}

	// create_song, then get_song gives the same song back
	text, made, failed := tool(t, session, "create_song", map[string]any{"song": object(t, agenttest.Song("good"))})
	if failed || made["id"] != "testsong11" || made["url"] != "http://localhost:5173/s/testsong11" || made["seconds"] != 11.0 ||
		!strings.Contains(text, "http://localhost:5173/s/testsong11") || !strings.Contains(text, "11 seconds") {
		t.Fatalf("create_song: failed %v: %s %v", failed, text, made)
	}
	if got := db.songs["testsong11"]; got.By != "mcp" || got.Kind != "song" {
		t.Errorf("stored: %+v", got)
	}
	// The studio can tell a song made through MCP from one shared from the
	// studio itself: reading it over the JSON API says where it came from.
	if by := origin(t, server, "testsong11"); by != "mcp" {
		t.Errorf(`a song made with create_song reads back with "by": %v, want "mcp"`, by)
	}
	shared, err := http.Post(server+"/api/songs", "application/json", strings.NewReader(`{"song":`+agenttest.Song("good")+`}`))
	if err != nil || shared.StatusCode != 201 {
		t.Fatalf("POST /api/songs: %v %v", shared, err)
	}
	var sharedBody map[string]string
	json.NewDecoder(shared.Body).Decode(&sharedBody)
	shared.Body.Close()
	if by := origin(t, server, sharedBody["id"]); by != "site" {
		t.Errorf(`a song shared with POST /api/songs reads back with "by": %v, want "site"`, by)
	}

	text, got, failed := tool(t, session, "get_song", map[string]any{"id": "testsong11"})
	if failed || got["id"] != "testsong11" || got["kind"] != "song" || got["by"] != "mcp" || got["song"].(map[string]any)["title"] != "Rainy day" || !strings.Contains(text, `"instruments":{"rain":"good"}`) {
		t.Errorf("get_song: failed %v: %s", failed, text)
	}

	// edit_song: only what changes; a new song that remembers the old one. A whole link is taken as an id.
	text, edited, failed := tool(t, session, "edit_song", map[string]any{"id": "http://localhost:5173/s/testsong11", "edit": map[string]any{"bpm": 120, "remove_tracks": []string{"Keys"}}})
	if failed || edited["id"] != "testsong13" {
		t.Fatalf("edit_song: failed %v: %s", failed, text)
	}
	if child := db.songs["testsong13"]; child.Parent != "testsong11" || child.By != "mcp" || !strings.Contains(string(child.JSON), `"bpm":120`) || strings.Contains(string(child.JSON), "Keys") || !strings.Contains(string(child.JSON), `"rain":"good"`) {
		t.Errorf("edited song: %+v %s", child, child.JSON)
	}
	if text, _, failed := tool(t, session, "edit_song", map[string]any{"id": "testsong11", "edit": map[string]any{"remove_tracks": []string{"Drums"}}}); !failed || !strings.Contains(text, "no track") {
		t.Errorf("a bad edit: failed %v: %s", failed, text)
	}
	for _, name := range []string{"get_song", "edit_song"} {
		if text, _, failed := tool(t, session, name, map[string]any{"id": "testsong99", "edit": map[string]any{"bpm": 100}}); !failed || !strings.Contains(text, "no song with the id") {
			t.Errorf("%s of an unknown song: failed %v: %s", name, failed, text)
		}
	}

	// An instrument on its own: a one-track song of kind instrument
	text, made, failed = tool(t, session, "create_instrument", map[string]any{"source": "good"})
	if failed || !strings.Contains(text, "rain/density") {
		t.Fatalf("create_instrument: failed %v: %s", failed, text)
	}
	if got := db.songs[made["id"].(string)]; got.Kind != "instrument" || got.Title != "Rain" || !strings.Contains(string(got.JSON), `"instruments":{"rain":"good"}`) {
		t.Errorf("stored instrument: %+v %s", got, got.JSON)
	}
	if text, _, failed := tool(t, session, "create_instrument", map[string]any{"source": "broken"}); !failed || !strings.Contains(text, "line 12") {
		t.Errorf("a broken instrument: failed %v: %s", failed, text)
	}

	// Each address may store only so many songs an hour through MCP (8 here, and eight calls were made)
	if text, _, failed := tool(t, session, "create_song", map[string]any{"song": object(t, agenttest.Song("good"))}); !failed || !strings.Contains(text, "Too many") {
		t.Errorf("past the hourly limit: failed %v: %s", failed, text)
	}
	if text, _, failed := tool(t, session, "compile_instrument", map[string]any{"source": "busy"}); !failed || !strings.Contains(text, "busy") {
		t.Errorf("a busy compiler: failed %v: %s", failed, text)
	}
}

const testInstrument = `declare name "Test";
import("stdfaust.lib");
freq = hslider("freq", 440, 20, 8000, 0.01);
gain = hslider("gain", 0.7, 0, 1, 0.01);
gate = button("gate");
tone = hslider("h:tone/bright", 0.5, 0, 1, 0.01);
process = os.osc(freq) * gain * en.adsre(0.01, 0.1, 0.5, 0.2, gate) * 0.3 : fi.lowpass(1, 500 + tone * 4000);
`

// compile_instrument on the real Faust compiler: a broken instrument comes
// back with the compiler's error and its line, a good one with its controls.
func TestMCPCompileInstrument(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("node is not installed: the test of compile_instrument on the real compiler is skipped")
	}
	if _, err := os.Stat("../../../node_modules/@grame/faustwasm"); err != nil {
		t.Skip("node_modules/@grame/faustwasm is missing (run npm ci): the test of compile_instrument on the real compiler is skipped")
	}
	s, _, _ := newServer(t, nil)
	compiler := faust.Start(faust.Options{Worker: "../../faustc/worker.mjs", Workers: 1, Logger: s.Log})
	t.Cleanup(compiler.Close)
	s.Compiler = compiler
	session, _ := connect(t, s)

	text, _, failed := tool(t, session, "compile_instrument", map[string]any{"source": strings.Replace(testInstrument, "tone * 4000", "tone * brightness", 1)})
	if !failed || !strings.Contains(text, "line 7: undefined symbol : brightness") {
		t.Errorf("a broken instrument: failed %v: %s", failed, text)
	}

	text, good, failed := tool(t, session, "compile_instrument", map[string]any{"source": testInstrument})
	if failed || good["name"] != "Test" {
		t.Fatalf("a good instrument: failed %v: %s", failed, text)
	}
	controls := good["controls"].([]any)
	if len(controls) != 1 {
		t.Fatalf("controls: %v", controls)
	}
	if c := controls[0].(map[string]any); c["key"] != "tone/bright" || c["min"] != 0.0 || c["max"] != 1.0 || c["init"] != 0.5 {
		t.Errorf("control: %v", c)
	}
	if peak := good["peak"].(float64); peak < 0.001 || peak > 1 {
		t.Errorf("peak %g", peak)
	}
	if !strings.Contains(text, "tone/bright: 0 to 1, default 0.5") {
		t.Errorf("words: %s", text)
	}

	// What the compiler must never be asked: refused before it runs
	text, _, failed = tool(t, session, "compile_instrument", map[string]any{"source": testInstrument + `x = library("/etc/passwd");`})
	if !failed || !strings.Contains(text, "is not allowed") {
		t.Errorf("a file read: failed %v: %s", failed, text)
	}
}

// create_song then get_song through MCP, stored in Firestore (the emulator)
// and compiled by the real compiler.
func TestMCPSongRoundTripOnTheEmulator(t *testing.T) {
	if os.Getenv("FIRESTORE_EMULATOR_HOST") == "" {
		t.Skip("FIRESTORE_EMULATOR_HOST is not set: the MCP round trip through Firestore is skipped (run it with `make test`, which starts the emulator)")
	}
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("node is not installed: the MCP round trip is skipped")
	}
	s, _, _ := newServer(t, nil)
	db, err := store.Open(context.Background(), s.Config.Project, s.Config.Database)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	compiler := faust.Start(faust.Options{Worker: "../../faustc/worker.mjs", Workers: 1, Logger: s.Log})
	t.Cleanup(compiler.Close)
	s.Store, s.Compiler = db, compiler
	session, server := connect(t, s)

	// The song has an instrument of its own, so the compiler runs too
	song := object(t, firstLight(t))
	song["instruments"] = map[string]any{"test": testInstrument}
	song["tracks"] = append(song["tracks"].([]any), map[string]any{"name": "Test", "instrument": "test", "params": map[string]any{"tone/bright": 0.8},
		"clips": map[string]any{song["sections"].([]any)[0].(map[string]any)["name"].(string): map[string]any{"notes": []any{[]any{0, 60, 1}}}}})

	text, made, failed := tool(t, session, "create_song", map[string]any{"song": song})
	if failed {
		t.Fatalf("create_song: %s", text)
	}
	id := made["id"].(string)
	if !store.ValidID(id) || made["url"] != "http://localhost:5173/s/"+id {
		t.Fatalf("create_song: %v", made)
	}
	_, got, failed := tool(t, session, "get_song", map[string]any{"id": id})
	back := got["song"].(map[string]any)
	if failed || back["title"] != song["title"] || back["instruments"].(map[string]any)["test"] != testInstrument || len(back["tracks"].([]any)) != len(song["tracks"].([]any)) {
		t.Errorf("get_song: failed %v: %v", failed, got)
	}

	stored, err := db.Song(context.Background(), id)
	if err != nil || stored.By != "mcp" || stored.Kind != "song" || stored.Title != song["title"] {
		t.Errorf("stored: %+v %v", stored, err)
	}
	// The same song is there for the studio, over the JSON API, marked as made through MCP
	if by := origin(t, server, id); by != "mcp" {
		t.Errorf(`over the API: "by" is %v, want "mcp"`, by)
	}

	// A control the instrument does not have is caught, with the ones it has
	song["tracks"].([]any)[len(song["tracks"].([]any))-1].(map[string]any)["params"] = map[string]any{"tone/brite": 0.8}
	text, _, failed = tool(t, session, "create_song", map[string]any{"song": song})
	if !failed || !strings.Contains(text, `control "tone/brite" does not exist on instrument "test"; it has: tone/bright`) {
		t.Errorf("a control that does not exist: failed %v: %s", failed, text)
	}
}
