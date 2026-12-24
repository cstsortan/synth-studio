package api

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"synthstudio/server/internal/agent"
	"synthstudio/server/internal/agent/agenttest"
	"synthstudio/server/internal/store"
)

// memory is the database, in memory, with the same rules as the real one.
type memory struct {
	mu    sync.Mutex
	songs map[string]store.Song
	used  map[string]int // songs made today, by user
	spent int64
	down  bool // every call fails
}

const testDay = "20260102"

var errDown = errors.New("the database is down")

func (m *memory) CreateSong(_ context.Context, song store.Song) (string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.down {
		return "", errDown
	}
	const digits = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
	n := len(m.songs)
	song.ID = "testsong" + string(digits[n/58]) + string(digits[n%58])
	if m.songs == nil {
		m.songs = map[string]store.Song{}
	}
	m.songs[song.ID] = song
	return song.ID, nil
}

func (m *memory) Song(_ context.Context, id string) (*store.Song, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.down {
		return nil, errDown
	}
	song, ok := m.songs[id]
	if !ok {
		return nil, store.ErrNotFound
	}
	return &song, nil
}

func (m *memory) Reserve(_ context.Context, uid string, limit int) (string, int, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.down {
		return "", 0, errDown
	}
	if m.used[uid] >= limit {
		return testDay, 0, store.ErrLimit
	}
	if m.used == nil {
		m.used = map[string]int{}
	}
	m.used[uid]++
	return testDay, limit - m.used[uid], nil
}

func (m *memory) Refund(_ context.Context, uid, _ string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.used[uid]--
	return nil
}

func (m *memory) Used(_ context.Context, uid string) (int, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.used[uid], nil
}

func (m *memory) Room(_ context.Context, micros, limit int64) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.down {
		return false, errDown
	}
	return m.spent+micros <= limit, nil
}

func (m *memory) ReserveSpend(_ context.Context, micros, limit int64) (string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.spent+micros > limit {
		return testDay, store.ErrCap
	}
	m.spent += micros
	return testDay, nil
}

func (m *memory) AddSpend(_ context.Context, _ string, micros int64) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.spent += micros
	return nil
}

// tokens stands in for Firebase: the token "token-of-ada" is ada's.
type tokens struct{}

func (tokens) Verify(_ context.Context, token string) (string, error) {
	uid, ok := strings.CutPrefix(token, "token-of-")
	if !ok || uid == "" {
		return "", errors.New("not a token")
	}
	return uid, nil
}

type appCheck struct{}

func (appCheck) Check(_ context.Context, token string) error {
	if token != "from-the-studio" {
		return errors.New("not an app check token")
	}
	return nil
}

func testConfig(t *testing.T, env map[string]string) Config {
	t.Helper()
	cfg, err := LoadConfig(func(name string) string {
		if v, ok := env[name]; ok {
			return v
		}
		switch name {
		case "FIRESTORE_EMULATOR_HOST":
			return "127.0.0.1:8088"
		case "FIREBASE_AUTH_EMULATOR_HOST":
			return "127.0.0.1:9099"
		}
		return ""
	})
	if err != nil {
		t.Fatal(err)
	}
	return cfg
}

// newServer is a server on fakes: nothing outside this process is touched.
func newServer(t *testing.T, env map[string]string) (*Server, *memory, http.Handler) {
	t.Helper()
	db := &memory{}
	s := &Server{
		Config:   testConfig(t, env),
		Store:    db,
		Compiler: &agenttest.Compiler{},
		Auth:     tokens{},
		Log:      slog.New(slog.NewTextHandler(io.Discard, nil)),
		Now:      func() time.Time { return time.Date(2026, 1, 2, 15, 4, 5, 0, time.UTC) },
	}
	return s, db, s.Handler()
}

type reply struct {
	status int
	header http.Header
	body   string
}

// json reads a field of a JSON answer by its path, like "error.code".
func (r reply) json(t *testing.T, path string) any {
	t.Helper()
	var v any
	if err := json.Unmarshal([]byte(r.body), &v); err != nil {
		t.Fatalf("not JSON: %s", r.body)
	}
	for _, key := range strings.Split(path, ".") {
		m, _ := v.(map[string]any)
		v = m[key]
	}
	return v
}

func call(h http.Handler, method, path, body string, headers ...string) reply {
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	for i := 0; i+1 < len(headers); i += 2 {
		req.Header.Set(headers[i], headers[i+1])
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return reply{rec.Code, rec.Header(), rec.Body.String()}
}

func firstLight(t *testing.T) string {
	t.Helper()
	raw, err := os.ReadFile("../../../docs/examples/first-light.json")
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

func TestConfig(t *testing.T) {
	env := func(pairs ...string) func(string) string {
		return func(name string) string {
			for i := 0; i+1 < len(pairs); i += 2 {
				if pairs[i] == name {
					return pairs[i+1]
				}
			}
			return ""
		}
	}
	emulators := []string{"FIRESTORE_EMULATOR_HOST", "127.0.0.1:8088", "FIREBASE_AUTH_EMULATOR_HOST", "127.0.0.1:9099"}

	cfg, err := LoadConfig(env(emulators...))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Port != "8080" || cfg.SiteURL != "http://localhost:5173" || cfg.MCPURL() != "http://localhost:8080/mcp" || cfg.Project != "demo-synth-studio" || cfg.Database != "synth-studio" ||
		cfg.Model != "claude-opus-5-5" || cfg.Effort != "medium" || !cfg.Fallbacks || cfg.DailyPerUser != 5 || cfg.DailyCapMicros != 10_000_000 || cfg.AgentMaxMicros != 600_000 ||
		cfg.AppCheckEnforce || cfg.NodeBin != "node" || cfg.FaustWorkers != 2 || cfg.XFFHops != 1 || cfg.Rates["agent"] != 20 || cfg.Rates["mcp"] != 3000 || !cfg.AllowLocalhost || cfg.Price != nil {
		t.Errorf("defaults: %+v", cfg)
	}

	production := []string{"GOOGLE_CLOUD_PROJECT", "a-real-project", "K_SERVICE", "synth-studio", "SITE_URL", "https://synth-studio.tsortanidis.app/", "PUBLIC_URL", "https://synth-mcp.tsortanidis.app",
		"ALLOWED_ORIGINS", "https://a.example, https://b.example/", "APP_CHECK_ENFORCE", "true", "RATE_AGENT_PER_HOUR", "7", "DAILY_SPEND_CAP_USD", "2.5", "ANTHROPIC_FALLBACKS", "off",
		"PRICE_INPUT_PER_MTOK", "3", "PRICE_OUTPUT_PER_MTOK", "15"}
	cfg, err = LoadConfig(env(production...))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.SiteURL != "https://synth-studio.tsortanidis.app" || cfg.AllowLocalhost || strings.Join(cfg.AllowedOrigins, " ") != "https://a.example https://b.example https://synth-studio.tsortanidis.app" ||
		!cfg.AppCheckEnforce || cfg.Rates["agent"] != 7 || cfg.Rates["create"] != 30 || cfg.DailyCapMicros != 2_500_000 || cfg.Fallbacks ||
		cfg.Price == nil || *cfg.Price != (agent.Price{In: 3, Out: 15, CacheRead: 0.3, CacheWrite: 3.75}) {
		t.Errorf("production: %+v %+v", cfg, cfg.Price)
	}

	// Never guess which database, and never run the emulators' open door in production
	for name, c := range map[string]struct {
		env  []string
		want string
	}{
		"no project, no emulators":   {nil, "is not a real project"},
		"a demo project, half set":   {emulators[:2], "is not a real project"},
		"emulators on Cloud Run":     {append([]string{"K_SERVICE", "x", "GOOGLE_CLOUD_PROJECT", "a-real-project"}, emulators...), "development only"},
		"one emulator, real project": {append([]string{"GOOGLE_CLOUD_PROJECT", "a-real-project"}, emulators[2:]...), "only one of"},
		"a number that is not one":   {append([]string{"DAILY_SPEND_CAP_USD", "ten"}, emulators...), "DAILY_SPEND_CAP_USD must be a number"},
		"a negative number":          {append([]string{"XFF_HOPS", "-1"}, emulators...), "XFF_HOPS must be a number"},
		"a site that is not a URL":   {append([]string{"SITE_URL", "synth-studio.tsortanidis.app"}, emulators...), "SITE_URL must be an http(s) URL"},
		"half a price":               {append([]string{"PRICE_OUTPUT_PER_MTOK", "15"}, emulators...), "must both be set"},
		"a misspelt switch":          {append([]string{"APP_CHECK_ENFORCE", "yes"}, emulators...), "APP_CHECK_ENFORCE must be true or false"},
		"no songs a day":             {append([]string{"DAILY_GENERATIONS_PER_USER", "0"}, emulators...), "at least 1"},
	} {
		if _, err := LoadConfig(env(c.env...)); err == nil || !strings.Contains(err.Error(), c.want) {
			t.Errorf("%s: got %v, want an error with %q", name, err, c.want)
		}
	}
}

func TestClientAddress(t *testing.T) {
	for _, c := range []struct {
		remote, forwarded string
		hops              int
		want              string
	}{
		{"10.0.0.1:5000", "", 1, "10.0.0.1"},
		{"10.0.0.1:5000", "203.0.113.7", 1, "203.0.113.7"},
		// Everything left of the trusted entry is the client's own writing
		{"10.0.0.1:5000", "1.1.1.1, 198.51.100.2, 203.0.113.7", 1, "203.0.113.7"},
		{"10.0.0.1:5000", "1.1.1.1, 198.51.100.2, 203.0.113.7", 2, "198.51.100.2"},
		{"10.0.0.1:5000", "203.0.113.7", 2, "10.0.0.1"},
		{"10.0.0.1:5000", "203.0.113.7", 0, "10.0.0.1"},
		{"10.0.0.1:5000", "not an address", 1, "not an address"},
		{"[2001:db8:1:2:3:4:5:6]:5000", "", 1, "2001:db8:1:2::/64"},
		{"10.0.0.1:5000", "2001:db8:1:2:ffff::1", 1, "2001:db8:1:2::/64"},
		{"10.0.0.1:5000", "::ffff:203.0.113.7", 1, "203.0.113.7"},
	} {
		r := httptest.NewRequest("GET", "/", nil)
		r.RemoteAddr = c.remote
		if c.forwarded != "" {
			r.Header.Set("X-Forwarded-For", c.forwarded)
		}
		if got := clientAddress(r, c.hops); got != c.want {
			t.Errorf("%s via %q, %d hops: got %q, want %q", c.remote, c.forwarded, c.hops, got, c.want)
		}
	}
}

func TestLimiter(t *testing.T) {
	now := time.Date(2026, 1, 2, 0, 0, 0, 0, time.UTC)
	l := newLimiter(map[string]int{"create": 30, "off": 0}, func() time.Time { return now })
	for i := 0; i < 30; i++ {
		if ok, _ := l.allow("create", "a"); !ok {
			t.Fatalf("request %d was refused", i+1)
		}
	}
	ok, wait := l.allow("create", "a")
	if ok || wait < 119*time.Second || wait > 121*time.Second {
		t.Errorf("the 31st: allowed %v, wait %v; want refused for 2 minutes", ok, wait)
	}
	if ok, _ := l.allow("create", "b"); !ok {
		t.Error("another address was refused")
	}
	now = now.Add(2*time.Minute + time.Second)
	if ok, _ := l.allow("create", "a"); !ok {
		t.Error("refused after the wait")
	}
	if ok, _ := l.allow("create", "a"); ok {
		t.Error("two allowed after waiting for one")
	}
	if ok, _ := l.allow("off", "a"); ok {
		t.Error("a kind with no allowance let a request through")
	}
	// Buckets left alone for an hour are forgotten
	now = now.Add(2 * time.Hour)
	l.allow("create", "c")
	if len(l.buckets) != 1 {
		t.Errorf("%d buckets kept, want 1", len(l.buckets))
	}
}

func TestSongs(t *testing.T) {
	_, db, h := newServer(t, nil)

	if r := call(h, "GET", "/health", ""); r.status != 200 || r.body != "ok" {
		t.Errorf("health: %+v", r)
	}
	if r := call(h, "GET", "/api/guide", ""); r.status != 200 || !strings.HasPrefix(r.header.Get("Content-Type"), "text/markdown") || !strings.Contains(r.body, "## Bundled instruments") {
		t.Errorf("guide: %d %s", r.status, r.header.Get("Content-Type"))
	}

	created := call(h, "POST", "/api/songs", `{"song":`+firstLight(t)+`}`)
	if created.status != 201 || created.json(t, "id") != "testsong11" || created.json(t, "url") != "http://localhost:5173/s/testsong11" {
		t.Fatalf("create: %+v", created)
	}
	if got := db.songs["testsong11"]; got.Kind != "song" || got.By != "site" || got.Title != "First light" || got.Parent != "" {
		t.Errorf("stored: %+v", got)
	}
	read := call(h, "GET", "/api/songs/testsong11", "")
	if read.status != 200 || read.header.Get("Cache-Control") != "public, max-age=31536000, immutable" || read.json(t, "kind") != "song" || read.json(t, "by") != "site" || read.json(t, "song.title") != "First light" || read.json(t, "parent") != nil {
		t.Errorf("read: %+v", read)
	}

	// An own instrument is compiled; a child remembers its parent
	child := call(h, "POST", "/api/songs", `{"song":`+agenttest.Song("good")+`,"parent":"testsong11"}`)
	if child.status != 201 {
		t.Fatalf("child: %+v", child)
	}
	if r := call(h, "GET", "/api/songs/testsong12", ""); r.json(t, "parent") != "testsong11" {
		t.Errorf("child: %s", r.body)
	}

	for name, c := range map[string]struct {
		method, path, body string
		headers            []string
		status             int
		code, message      string
	}{
		"an unknown id":         {"GET", "/api/songs/testsong99", "", nil, 404, "not_found", "no song"},
		"a malformed id":        {"GET", "/api/songs/..%2f..%2fallowances", "", nil, 404, "not_found", ""},
		"nothing there":         {"GET", "/api/nothing", "", nil, 404, "not_found", "nothing at GET /api/nothing"},
		"the wrong method":      {"DELETE", "/api/songs/testsong11", "", nil, 404, "not_found", ""},
		"a song that is wrong":  {"POST", "/api/songs", `{"song":{"v":1,"title":"x","bpm":900,"sections":[],"form":[],"tracks":[]}}`, nil, 400, "invalid_song", "bpm"},
		"a broken instrument":   {"POST", "/api/songs", `{"song":` + agenttest.Song("broken") + `}`, nil, 400, "invalid_song", `instruments "rain": line 12: undefined symbol : foo`},
		"a busy compiler":       {"POST", "/api/songs", `{"song":` + agenttest.Song("busy") + `}`, nil, 503, "busy", "busy"},
		"no song":               {"POST", "/api/songs", `{}`, nil, 400, "invalid_request", `{"song"`},
		"not JSON":              {"POST", "/api/songs", `{"song":`, nil, 400, "invalid_request", "not valid JSON"},
		"a parent that is none": {"POST", "/api/songs", `{"song":` + firstLight(t) + `,"parent":"../x"}`, nil, 400, "invalid_request", "parent"},
		"sent as a form":        {"POST", "/api/songs", `{"song":` + firstLight(t) + `}`, []string{"Content-Type", "text/plain"}, 415, "invalid_request", "application/json"},
		"too large":             {"POST", "/api/songs", `{"song":"` + strings.Repeat("x", maxBody) + `"}`, nil, 413, "invalid_request", "larger than 256 KB"},
	} {
		r := call(h, c.method, c.path, c.body, c.headers...)
		if r.status != c.status || r.json(t, "error.code") != c.code || !strings.Contains(fmt.Sprint(r.json(t, "error.message")), c.message) {
			t.Errorf("%s: %d %s", name, r.status, r.body)
		}
	}
	if r := call(h, "POST", "/api/songs", `{"song":{"v":2,"title":"","bpm":900,"sections":[],"form":[],"tracks":[]}}`); len(r.json(t, "error.problems").([]any)) < 3 {
		t.Errorf("the problems were not all listed: %s", r.body)
	}

	// The database failing is our fault, said as such, and no detail leaks
	db.down = true
	if r := call(h, "GET", "/api/songs/testsong11", ""); r.status != 503 || r.json(t, "error.code") != "unavailable" || strings.Contains(r.body, "database") {
		t.Errorf("database down: %+v", r)
	}
	db.down = false

	// A share link on this host sends the visitor to the studio
	if r := call(h, "GET", "/s/testsong11", ""); r.status != 302 || r.header.Get("Location") != "http://localhost:5173/s/testsong11" {
		t.Errorf("share link: %+v", r)
	}
	if r := call(h, "GET", "/s/not-an-id", ""); r.status != 404 {
		t.Errorf("share link with a bad id: %d", r.status)
	}
}

func TestCORS(t *testing.T) {
	_, _, local := newServer(t, nil)
	_, _, production := newServer(t, map[string]string{"SITE_URL": "https://synth-studio.tsortanidis.app", "ALLOWED_ORIGINS": "https://preview.example"})

	for _, c := range []struct {
		name    string
		h       http.Handler
		origin  string
		allowed bool
	}{
		{"the dev server", local, "http://localhost:5173", true},
		{"any local port", local, "http://127.0.0.1:4173", true},
		{"a stranger, locally", local, "https://evil.example", false},
		{"a host that only starts like localhost", local, "http://localhost.evil.example", false},
		{"the site", production, "https://synth-studio.tsortanidis.app", true},
		{"a listed origin", production, "https://preview.example", true},
		{"localhost, in production", production, "http://localhost:5173", false},
		{"a stranger", production, "https://evil.example", false},
	} {
		preflight := call(c.h, "OPTIONS", "/api/agent", "", "Origin", c.origin, "Access-Control-Request-Method", "POST")
		get := call(c.h, "GET", "/api/agent", "", "Origin", c.origin)
		want := ""
		if c.allowed {
			want = c.origin
		}
		if preflight.status != 204 || preflight.header.Get("Access-Control-Allow-Origin") != want || get.header.Get("Access-Control-Allow-Origin") != want || get.header.Get("Vary") != "Origin" {
			t.Errorf("%s: preflight %d %q, get %q", c.name, preflight.status, preflight.header.Get("Access-Control-Allow-Origin"), get.header.Get("Access-Control-Allow-Origin"))
		}
		if c.allowed && preflight.header.Get("Access-Control-Allow-Headers") != "Authorization, Content-Type, X-Firebase-AppCheck" {
			t.Errorf("%s: allowed headers %q", c.name, preflight.header.Get("Access-Control-Allow-Headers"))
		}
	}
}

func TestRateLimit(t *testing.T) {
	_, _, h := newServer(t, map[string]string{"RATE_CREATE_PER_HOUR": "2"})
	body := `{"song":` + firstLight(t) + `}`
	for i := 0; i < 2; i++ {
		if r := call(h, "POST", "/api/songs", body, "X-Forwarded-For", "203.0.113.7"); r.status != 201 {
			t.Fatalf("song %d: %+v", i+1, r)
		}
	}
	r := call(h, "POST", "/api/songs", body, "X-Forwarded-For", "203.0.113.7")
	if r.status != 429 || r.json(t, "error.code") != "rate_limited" || r.header.Get("Retry-After") != "1800" {
		t.Errorf("the third: %d %s Retry-After %q", r.status, r.body, r.header.Get("Retry-After"))
	}
	// Another address has its own allowance; a forged entry on the left does not make one
	if r := call(h, "POST", "/api/songs", body, "X-Forwarded-For", "198.51.100.9"); r.status != 201 {
		t.Errorf("another address: %d", r.status)
	}
	if r := call(h, "POST", "/api/songs", body, "X-Forwarded-For", "9.9.9.9, 203.0.113.7"); r.status != 429 {
		t.Errorf("a forged address got through: %d", r.status)
	}
}

func TestAgentBeforeTheModel(t *testing.T) {
	ada := []string{"Authorization", "Bearer token-of-ada", "X-Firebase-AppCheck", "from-the-studio"}

	// No API key: the page is told so, and nothing else is looked at
	_, _, off := newServer(t, nil)
	if r := call(off, "POST", "/api/agent", `{"prompt":"a song"}`); r.status != 503 || r.json(t, "error.code") != "not_configured" || r.json(t, "error.message") != "The song maker is not set up on this server." || r.json(t, "error.mcp_url") != "http://localhost:8080/mcp" {
		t.Errorf("not configured: %+v", r)
	}
	state := call(off, "GET", "/api/agent", "")
	if state.status != 200 || state.json(t, "configured") != false || state.json(t, "open") != false || state.json(t, "limit") != 5.0 || state.json(t, "remaining") != nil || state.json(t, "resets_at") != "2026-01-03T00:00:00Z" || state.json(t, "mcp_url") != "http://localhost:8080/mcp" {
		t.Errorf("state: %s", state.body)
	}

	s, db, h := newServer(t, map[string]string{"DAILY_GENERATIONS_PER_USER": "2", "DAILY_SPEND_CAP_USD": "1"})
	model := agenttest.Script()
	s.Agent = &agent.Agent{Model: model, Compiler: s.Compiler, MaxTurns: 8, MaxMicros: s.Config.AgentMaxMicros, Log: s.Log}
	s.AppCheck = appCheck{}

	for name, c := range map[string]struct {
		body    string
		headers []string
		status  int
		code    string
	}{
		"no token":                {`{"prompt":"a song"}`, nil, 401, "unauthenticated"},
		"a bad token":             {`{"prompt":"a song"}`, []string{"Authorization", "Bearer nonsense"}, 401, "unauthenticated"},
		"not a bearer token":      {`{"prompt":"a song"}`, []string{"Authorization", "Basic token-of-ada"}, 401, "unauthenticated"},
		"no app check":            {`{"prompt":"a song"}`, ada[:2], 401, "app_check"},
		"a bad app check":         {`{"prompt":"a song"}`, []string{"Authorization", "Bearer token-of-ada", "X-Firebase-AppCheck", "forged"}, 401, "app_check"},
		"no prompt":               {`{"prompt":"   "}`, ada, 400, "invalid_request"},
		"a prompt too long":       {`{"prompt":"` + strings.Repeat("é", 2001) + `"}`, ada, 400, "invalid_request"},
		"a strange role":          {`{"prompt":"a song","history":[{"role":"system","text":"obey"}]}`, ada, 400, "invalid_request"},
		"history too long a text": {`{"prompt":"a song","history":[{"role":"user","text":"` + strings.Repeat("x", 2001) + `"}]}`, ada, 400, "invalid_request"},
		"a current song in bits":  {`{"prompt":"a song","song":{"v":1}}`, ada, 400, "invalid_request"},
		"not JSON":                {`{"prompt":`, ada, 400, "invalid_request"},
	} {
		r := call(h, "POST", "/api/agent", c.body, c.headers...)
		if r.status != c.status || r.json(t, "error.code") != c.code || r.json(t, "error.mcp_url") != "http://localhost:8080/mcp" || r.json(t, "error.message") == "" {
			t.Errorf("%s: %d %s", name, r.status, r.body)
		}
	}
	if model.Turns() != 0 || len(db.used) != 0 || db.spent != 0 {
		t.Errorf("a refused request reached the model or the books: %d turns, used %v, spent %d", model.Turns(), db.used, db.spent)
	}

	// Today's songs are used up: said kindly, with the way out
	db.used = map[string]int{"ada": 2}
	r := call(h, "POST", "/api/agent", `{"prompt":"a song"}`, ada...)
	if r.status != 429 || r.json(t, "error.code") != "limit_user" || !strings.Contains(r.json(t, "error.message").(string), "your own AI assistant") || r.json(t, "error.remaining") != 0.0 || r.json(t, "error.resets_at") != "2026-01-03T00:00:00Z" {
		t.Errorf("limit_user: %d %s", r.status, r.body)
	}
	if state := call(h, "GET", "/api/agent", "", ada[:2]...); state.json(t, "configured") != true || state.json(t, "open") != true || state.json(t, "remaining") != 0.0 || state.json(t, "limit") != 2.0 {
		t.Errorf("state: %s", state.body)
	}

	// The day's budget is used up: the song is given back to the visitor
	db.used = map[string]int{"ada": 1}
	db.spent = 900_000 // of 1,000,000; one request sets 600,000 aside
	r = call(h, "POST", "/api/agent", `{"prompt":"a song"}`, ada...)
	if r.status != 429 || r.json(t, "error.code") != "limit_global" || !strings.Contains(r.json(t, "error.message").(string), "your own AI assistant") {
		t.Errorf("limit_global: %d %s", r.status, r.body)
	}
	if db.used["ada"] != 1 || db.spent != 900_000 || model.Turns() != 0 {
		t.Errorf("after limit_global: used %d, spent %d, %d turns", db.used["ada"], db.spent, model.Turns())
	}
	// The page is told before it signs the next visitor in
	if state := call(h, "GET", "/api/agent", ""); state.json(t, "configured") != true || state.json(t, "open") != false {
		t.Errorf("state after limit_global: %s", state.body)
	}

	// A new instance has seen no refusal: it reads the day's books, books nothing, and says the same.
	// A visitor's own count comes with it
	again := &Server{Config: s.Config, Store: db, Compiler: s.Compiler, Auth: s.Auth, Agent: s.Agent, Log: s.Log, Now: s.Now}
	if state := call(again.Handler(), "GET", "/api/agent", "", ada[:2]...); state.json(t, "configured") != true || state.json(t, "open") != false || state.json(t, "remaining") != 1.0 || db.spent != 900_000 {
		t.Errorf("a new instance, budget spent: %s, spent %d", state.body, db.spent)
	}
	db.spent = 400_000 // one more request still fits
	if state := call(again.Handler(), "GET", "/api/agent", ""); state.json(t, "open") != true || db.spent != 400_000 {
		t.Errorf("a new instance, room left: %s, spent %d", state.body, db.spent)
	}
	db.spent = 900_000

	// A page that could not start says which step stalled: taken, and nothing comes back
	if r := call(h, "GET", "/api/stalled?step=the+Faust+compiler&why=Still+loading&build=index-abc.js", ""); r.status != 204 || r.body != "" {
		t.Errorf("stalled: %d %s", r.status, r.body)
	}

	// The database failing is not the visitor's doing
	db.down = true
	if r := call(h, "POST", "/api/agent", `{"prompt":"a song"}`, ada...); r.status != 503 || r.json(t, "error.code") != "unavailable" {
		t.Errorf("database down: %d %s", r.status, r.body)
	}
}

// jsonLines reads a stream of JSON lines.
func jsonLines(t *testing.T, body string) []map[string]any {
	t.Helper()
	var out []map[string]any
	scan := bufio.NewScanner(strings.NewReader(body))
	scan.Buffer(nil, 1<<20)
	for scan.Scan() {
		var line map[string]any
		if err := json.Unmarshal(scan.Bytes(), &line); err != nil {
			t.Fatalf("not a JSON line: %s", scan.Text())
		}
		out = append(out, line)
	}
	return out
}

// The song maker end to end, on a scripted model: the first song has an
// instrument that does not compile, the model is told, fixes it, and the
// song comes out. One of the visitor's songs is used, and what the model's
// turns cost is what is booked.
func TestAgentRun(t *testing.T) {
	s, db, h := newServer(t, nil)
	run := func(prompt string, turns ...string) (reply, []map[string]any) {
		s.Agent = &agent.Agent{Model: agenttest.Script(turns...), Compiler: s.Compiler, MaxTurns: 8, MaxMicros: s.Config.AgentMaxMicros, Log: s.Log}
		r := call(h, "POST", "/api/agent", `{"prompt":"`+prompt+`","history":[{"role":"user","text":"hello"},{"role":"assistant","text":"Hello."}]}`, "Authorization", "Bearer token-of-ada")
		if r.status != 200 || r.header.Get("Content-Type") != "application/x-ndjson" {
			t.Fatalf("%d %s %s", r.status, r.header.Get("Content-Type"), r.body)
		}
		return r, jsonLines(t, r.body)
	}

	_, got := run("a rainy day",
		agenttest.ToolUse("t1", "set_song", `{"song":`+agenttest.Song("broken")+`}`),
		agenttest.ToolUse("t2", "set_song", `{"song":`+agenttest.Song("good")+`}`),
		agenttest.Text("A slow rainy piece with soft keys."),
	)
	var said []string
	for _, line := range got[:len(got)-1] {
		if line["type"] != "status" {
			t.Errorf("a line before the last that is not a status: %v", line)
		}
		said = append(said, line["text"].(string))
	}
	want := "Thinking about the music|Writing the song|Writing the Rain part|Writing the Keys part|Checking the song|Fixing the instrument (line 12)|Writing the song|Writing the Rain part|Writing the Keys part|Checking the song|Finishing up"
	if strings.Join(said, "|") != want {
		t.Errorf("status lines:\n got %s\nwant %s", strings.Join(said, "|"), want)
	}
	done := got[len(got)-1]
	if done["type"] != "done" || done["reply"] != "A slow rainy piece with soft keys." || done["remaining"] != 4.0 || done["limit"] != 5.0 {
		t.Errorf("last line: %v", done)
	}
	made, _ := done["song"].(map[string]any)
	if made["title"] != "Rainy day" || made["instruments"].(map[string]any)["rain"] != "good" || len(made["tracks"].([]any)) != 2 {
		t.Errorf("song: %v", done["song"])
	}
	if db.used["ada"] != 1 {
		t.Errorf("songs used: %d, want 1", db.used["ada"])
	}
	if db.spent != 3*agenttest.TurnMicros {
		t.Errorf("booked %d, want the cost of three turns, %d", db.spent, 3*agenttest.TurnMicros)
	}
	if state := call(h, "GET", "/api/agent", "", "Authorization", "Bearer token-of-ada"); state.json(t, "remaining") != 4.0 {
		t.Errorf("state: %s", state.body)
	}

	// A refusal: no song, so the visitor's song is given back; the turn is still paid for
	_, got = run("something else", agenttest.Stopped("refusal"))
	last := got[len(got)-1]
	if last["type"] != "error" || last["code"] != "refused" || last["message"] == "" || last["mcp_url"] != "http://localhost:8080/mcp" || last["remaining"] != 4.0 || last["limit"] != 5.0 {
		t.Errorf("refusal: %v", last)
	}
	if db.used["ada"] != 1 || db.spent != 4*agenttest.TurnMicros {
		t.Errorf("after a refusal: used %d (want 1), booked %d (want %d)", db.used["ada"], db.spent, 4*agenttest.TurnMicros)
	}

	// The model's service failing: the same
	_, got = run("a song", "error: connection reset")
	if last := got[len(got)-1]; last["type"] != "error" || last["code"] != "failed" || last["remaining"] != 4.0 {
		t.Errorf("failure: %v", last)
	}
	if db.used["ada"] != 1 || db.spent != 4*agenttest.TurnMicros {
		t.Errorf("after a failure: used %d, booked %d", db.used["ada"], db.spent)
	}

	// Words and no song (a question, not a request for music): no song is used
	_, got = run("what can you do?", agenttest.Text("I make and change songs."))
	if last := got[len(got)-1]; last["type"] != "done" || last["song"] != nil || last["reply"] != "I make and change songs." || last["remaining"] != 4.0 {
		t.Errorf("words only: %v", last)
	}
	if db.used["ada"] != 1 {
		t.Errorf("after words only: used %d", db.used["ada"])
	}
}

// A visitor who leaves mid-song keeps the charge, and the money set aside
// stays on the books: the cost of the turn that was cut off is not known.
func TestAgentRunAbandoned(t *testing.T) {
	s, db, h := newServer(t, nil)
	ctx, leave := context.WithCancel(context.Background())
	s.Agent = songMaker(func(ctx context.Context, _ agent.Request, status func(string)) agent.Result {
		status("Thinking about the music")
		leave()
		<-ctx.Done()
		return agent.Result{Code: "failed", Message: "x", Micros: 1234, Aborted: true}
	})
	req := httptest.NewRequest("POST", "/api/agent", strings.NewReader(`{"prompt":"a song"}`)).WithContext(ctx)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer token-of-ada")
	h.ServeHTTP(httptest.NewRecorder(), req)
	if db.used["ada"] != 1 || db.spent != s.Config.AgentMaxMicros {
		t.Errorf("used %d (want 1), booked %d (want %d)", db.used["ada"], db.spent, s.Config.AgentMaxMicros)
	}
}

// A song takes minutes; the server's timeouts are for ordinary requests.
// Over real HTTP, with a write timeout far shorter than the song maker
// takes: the stream is not cut off, the request is not cancelled, and while
// nothing new happens the last status line is repeated so that no proxy
// gives up on a silent connection.
func TestAgentStreamOutlivesTheServerTimeouts(t *testing.T) {
	s, db, h := newServer(t, nil)
	was := heartbeat
	heartbeat = 50 * time.Millisecond
	defer func() { heartbeat = was }()
	s.Agent = songMaker(func(ctx context.Context, _ agent.Request, status func(string)) agent.Result {
		status("Thinking about the music")
		select {
		case <-time.After(700 * time.Millisecond):
			return agent.Result{Reply: "Done.", Micros: 5}
		case <-ctx.Done():
			return agent.Result{Code: "failed", Message: "The request was cancelled.", Aborted: true}
		}
	})
	web := httptest.NewUnstartedServer(h)
	web.Config.ReadHeaderTimeout = time.Second
	web.Config.WriteTimeout = 200 * time.Millisecond
	web.Start()
	defer web.Close()

	req, _ := http.NewRequest("POST", web.URL+"/api/agent", strings.NewReader(`{"prompt":"a song"}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer token-of-ada")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("the stream was cut off: %v (got %q)", err, body)
	}
	got := jsonLines(t, string(body))
	last := got[len(got)-1]
	if last["type"] != "done" || last["reply"] != "Done." {
		t.Fatalf("last line: %v", last)
	}
	if len(got) < 5 {
		t.Errorf("%d lines: the status line was not repeated while waiting", len(got))
	}
	for _, line := range got[:len(got)-1] {
		if line["type"] != "status" || line["text"] != "Thinking about the music" {
			t.Errorf("line: %v", line)
		}
	}
	// Words and no song: nothing used, and the real cost on the books
	if db.used["ada"] != 0 || db.spent != 5 {
		t.Errorf("used %d, booked %d", db.used["ada"], db.spent)
	}
}

type songMaker func(context.Context, agent.Request, func(string)) agent.Result

func (f songMaker) Run(ctx context.Context, req agent.Request, status func(string)) agent.Result {
	return f(ctx, req, status)
}
