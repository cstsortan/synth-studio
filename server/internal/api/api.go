// Package api is the server's HTTP surface: the JSON API the studio calls,
// the song maker's endpoint, and the MCP server. One service, plain net/http.
package api

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"mime"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"synthstudio/server/internal/agent"
	"synthstudio/server/internal/faust"
	"synthstudio/server/internal/store"
	"synthstudio/server/internal/studio"
)

// maxBody is the largest request body read (twice this for MCP). A song is
// at most 200,000 characters; this leaves room for the rest of a request
// around it.
const maxBody = 256 << 10

// Store is the database, as the handlers need it. *store.Store is one.
type Store interface {
	CreateSong(ctx context.Context, song store.Song) (id string, err error)
	Song(ctx context.Context, id string) (*store.Song, error)
	Reserve(ctx context.Context, uid string, limit int) (day string, remaining int, err error)
	Refund(ctx context.Context, uid, day string) error
	Used(ctx context.Context, uid string) (int, error)
	Room(ctx context.Context, micros, limit int64) (bool, error)
	ReserveSpend(ctx context.Context, micros, limit int64) (day string, err error)
	AddSpend(ctx context.Context, day string, micros int64) error
}

// Verifier says whose Firebase ID token this is. *auth.Firebase is one.
type Verifier interface {
	Verify(ctx context.Context, idToken string) (uid string, err error)
}

// AppChecker says whether an App Check token is good. *auth.AppCheck is one.
type AppChecker interface {
	Check(ctx context.Context, token string) error
}

// SongMaker makes a song from a request. *agent.Agent is one.
type SongMaker interface {
	Run(ctx context.Context, req agent.Request, status func(string)) agent.Result
}

// Server is the service. Fill in the fields, then call Handler.
type Server struct {
	Config   Config
	Store    Store
	Compiler studio.Compiler
	Auth     Verifier
	AppCheck AppChecker // nil: App Check is not enforced
	Agent    SongMaker  // nil: the song maker is not set up (no API key)
	Log      *slog.Logger
	Now      func() time.Time // nil: time.Now

	limits *limiter
	// Until when (Unix seconds) the song maker is taken to be closed: set
	// when a request finds the day's budget spent. The page asks for this
	// before it signs a visitor in, so nobody is signed in only to be refused.
	closedUntil atomic.Int64
}

// stalled takes a page's word that it could not start (the first script in
// the studio's index.html sends it): which step, why, and the name of the
// page's script. It is kept in the log and nowhere else.
func (s *Server) stalled(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	clip := func(text string, n int) string {
		if len(text) > n {
			return text[:n]
		}
		return text
	}
	s.Log.Warn("a page did not start", "step", clip(q.Get("step"), 80), "why", clip(q.Get("why"), 200), "build", clip(q.Get("build"), 80))
	w.WriteHeader(http.StatusNoContent)
}

// Handler is the whole service as one http.Handler.
func (s *Server) Handler() http.Handler {
	if s.Now == nil {
		s.Now = time.Now
	}
	if s.Log == nil {
		s.Log = slog.Default()
	}
	s.limits = newLimiter(s.Config.Rates, s.Now)

	mux := http.NewServeMux()
	// Touches nothing: it must answer while everything else is still starting.
	// Not /healthz: Cloud Run keeps some paths that end in z for itself and answers them with its own 404.
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, _ *http.Request) { io.WriteString(w, "ok") })
	mux.HandleFunc("GET /{$}", func(w http.ResponseWriter, _ *http.Request) {
		fmt.Fprintf(w, "Synth studio: the song API and MCP server.\nStudio: %s\nGuide: %s/api/guide\nMCP: %s\n", s.Config.SiteURL, s.Config.PublicURL, s.Config.MCPURL())
	})
	mux.Handle("GET /api/guide", s.limited("read", s.guide))
	mux.Handle("POST /api/songs", s.limited("create", s.createSong))
	mux.Handle("GET /api/songs/{id}", s.limited("read", s.readSong))
	mux.Handle("GET /api/agent", s.limited("read", s.agentState))
	mux.Handle("POST /api/agent", s.limited("agent", s.agentRun))
	mux.Handle("GET /api/stalled", s.limited("read", s.stalled))
	mux.HandleFunc("/api/", func(w http.ResponseWriter, r *http.Request) {
		s.fail(w, http.StatusNotFound, "not_found", "There is nothing at "+r.Method+" "+r.URL.Path+".")
	})
	mux.HandleFunc("GET /s/{id}", s.shareLink)
	mux.Handle("/mcp", s.limited("mcp", s.mcp().ServeHTTP))
	return s.cors(mux)
}

// cors lets the studio, which is served from another origin, call /api.
func (s *Server) cors(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.URL.Path, "/api/") {
			next.ServeHTTP(w, r)
			return
		}
		w.Header().Add("Vary", "Origin")
		if origin := r.Header.Get("Origin"); s.allowedOrigin(origin) {
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Set("Access-Control-Expose-Headers", "Retry-After")
			if r.Method == http.MethodOptions {
				w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
				w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Firebase-AppCheck")
				w.Header().Set("Access-Control-Max-Age", "600")
			}
		}
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (s *Server) allowedOrigin(origin string) bool {
	if origin == "" {
		return false
	}
	for _, allowed := range s.Config.AllowedOrigins {
		if origin == allowed {
			return true
		}
	}
	if s.Config.AllowLocalhost {
		if u, err := url.Parse(origin); err == nil && u.Scheme == "http" && (u.Hostname() == "localhost" || u.Hostname() == "127.0.0.1") {
			return true
		}
	}
	return false
}

// limited is what every route with a cost goes through: it holds each
// address to its hourly number of requests of a kind, and reads the request
// body, which must arrive whole, promptly and within the size limit, before
// the handler runs.
func (s *Server) limited(kind string, next http.HandlerFunc) http.Handler {
	limit := int64(maxBody)
	if kind == "mcp" {
		limit *= 2 // a song inside a JSON-RPC envelope
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		address := clientAddress(r, s.Config.XFFHops)
		if ok, wait := s.limits.allow(kind, address); !ok {
			// The address is logged here and nowhere else: to see who is being
			// held back, and to check XFF_HOPS on a new deployment (it must
			// be the visitor's address, not a proxy's).
			s.Log.Warn("rate limited", "kind", kind, "address", address)
			s.tooMany(w, wait)
			return
		}
		// The MCP tools limit some calls further and need to know who is calling.
		// Whatever the client put in this header is replaced.
		r.Header.Set(addressHeader, address)

		// The body is read here, against the clock, so that a client cannot
		// hold a connection open by sending it a byte at a time. The clock is
		// then stopped: a read deadline left running would end the request
		// when it passed, and compiling instruments or writing a song takes
		// longer than any sensible time to send 256 KB.
		if r.Method == http.MethodPost {
			rc := http.NewResponseController(w)
			_ = rc.SetReadDeadline(time.Now().Add(bodyTimeout)) // not supported by a test recorder, which has no connection
			raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, limit))
			_ = rc.SetReadDeadline(time.Time{})
			var tooLarge *http.MaxBytesError
			switch {
			case errors.As(err, &tooLarge):
				s.fail(w, http.StatusRequestEntityTooLarge, "invalid_request", fmt.Sprintf("The request is larger than %d KB.", limit>>10), "mcp_url", s.Config.MCPURL())
				return
			case err != nil:
				s.fail(w, http.StatusBadRequest, "invalid_request", "The request could not be read.", "mcp_url", s.Config.MCPURL())
				return
			}
			r.Body = io.NopCloser(bytes.NewReader(raw))
			r.ContentLength = int64(len(raw))
		}
		next(w, r)
	})
}

// bodyTimeout is how long a client has to send its request body.
const bodyTimeout = 30 * time.Second

const addressHeader = "X-Synth-Client-Address"

func (s *Server) tooMany(w http.ResponseWriter, wait time.Duration) {
	seconds := int(math.Ceil(wait.Seconds()))
	w.Header().Set("Retry-After", strconv.Itoa(seconds))
	s.fail(w, http.StatusTooManyRequests, "rate_limited", "Too many requests from this address. Try again in "+human(wait)+".", "mcp_url", s.Config.MCPURL())
}

func human(d time.Duration) string {
	if d < time.Minute {
		return "a minute"
	}
	return fmt.Sprintf("%d minutes", int(math.Ceil(d.Minutes())))
}

// fail answers with an error as JSON: {"error": {"code", "message", ...}}.
// extra is pairs of further fields.
func (s *Server) fail(w http.ResponseWriter, status int, code, message string, extra ...any) {
	body := map[string]any{"code": code, "message": message}
	for i := 0; i+1 < len(extra); i += 2 {
		body[extra[i].(string)] = extra[i+1]
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, status, map[string]any{"error": body})
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(status)
	enc := json.NewEncoder(w)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(body)
}

// readJSON reads a request body (already read from the network and within
// the size limit, see limited) into v. When it cannot, it returns the status
// and the message to answer with.
func readJSON(r *http.Request, v any) (status int, message string) {
	// A browser can only send application/json across origins after asking
	// (a preflight), so requiring it keeps other websites from posting here
	// through their visitors.
	if kind, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type")); kind != "application/json" {
		return http.StatusUnsupportedMediaType, "Send the request as JSON, with Content-Type: application/json."
	}
	raw, err := io.ReadAll(r.Body)
	if err != nil {
		return http.StatusBadRequest, "The request could not be read."
	}
	if err := json.Unmarshal(raw, v); err != nil {
		return http.StatusBadRequest, "The request is not valid JSON: " + err.Error()
	}
	return 0, ""
}

func (s *Server) guide(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "text/markdown; charset=utf-8")
	w.Header().Set("Cache-Control", "public, max-age=300")
	io.WriteString(w, studio.Guide())
}

// link is where a stored song opens in the studio.
func (s *Server) link(id string) string { return s.Config.SiteURL + "/s/" + id }

// save checks a song and stores it. problems are for whoever wrote the song.
func (s *Server) save(ctx context.Context, raw []byte, kind, by, parent string) (id string, checked *studio.Checked, problems []string, err error) {
	checked, problems, err = studio.Check(ctx, s.Compiler, raw)
	if err != nil || problems != nil {
		return "", nil, problems, err
	}
	id, err = s.store(ctx, checked, kind, by, parent)
	return id, checked, nil, err
}

func (s *Server) store(ctx context.Context, checked *studio.Checked, kind, by, parent string) (string, error) {
	return s.Store.CreateSong(ctx, store.Song{JSON: checked.Song.JSON(), Title: checked.Song.Title, Kind: kind, By: by, Parent: parent})
}

// unavailable answers for a failure that is ours, not the request's.
func (s *Server) unavailable(w http.ResponseWriter, what string, err error) {
	if errors.Is(err, faust.ErrBusy) {
		w.Header().Set("Retry-After", "10")
		s.fail(w, http.StatusServiceUnavailable, "busy", "The instrument compiler is busy. Try again in a moment.")
		return
	}
	s.Log.Error(what, "err", err)
	s.fail(w, http.StatusServiceUnavailable, "unavailable", "That did not work on our side. Try again in a moment.")
}

func (s *Server) createSong(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Song   json.RawMessage `json:"song"`
		Parent string          `json:"parent"`
	}
	if status, message := readJSON(r, &body); status != 0 {
		s.fail(w, status, "invalid_request", message)
		return
	}
	if len(body.Song) == 0 {
		s.fail(w, http.StatusBadRequest, "invalid_request", `Send {"song": {...}}.`)
		return
	}
	if body.Parent != "" && !store.ValidID(body.Parent) {
		s.fail(w, http.StatusBadRequest, "invalid_request", "parent is not the id of a song.")
		return
	}
	id, _, problems, err := s.save(r.Context(), body.Song, "song", "site", body.Parent)
	switch {
	case err != nil:
		s.unavailable(w, "storing a song", err)
	case problems != nil:
		s.fail(w, http.StatusBadRequest, "invalid_song", "This song cannot be shared yet: "+problems[0], "problems", problems)
	default:
		writeJSON(w, http.StatusCreated, map[string]string{"id": id, "url": s.link(id)})
	}
}

func (s *Server) readSong(w http.ResponseWriter, r *http.Request) {
	song, err := s.Store.Song(r.Context(), r.PathValue("id"))
	switch {
	case errors.Is(err, store.ErrNotFound):
		s.fail(w, http.StatusNotFound, "not_found", "There is no song with this link.")
		return
	case err != nil:
		s.unavailable(w, "reading a song", err)
		return
	}
	// by is where the song came from: "site" (shared from the studio) or
	// "mcp" (made by someone's own AI assistant through the MCP server). The song
	// maker's songs are not stored by the server; when one is shared from
	// the studio it is a "site" song like any other.
	body := map[string]any{"id": song.ID, "song": json.RawMessage(song.JSON), "kind": song.Kind, "by": song.By}
	if song.Parent != "" {
		body["parent"] = song.Parent
	}
	// A stored song never changes (an edit is a new song under a new id), so
	// browsers and any cache in front may keep it for good.
	w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	writeJSON(w, http.StatusOK, body)
}

// shareLink makes /s/{id} work on this host too: it sends the visitor to the
// studio, where the song opens.
func (s *Server) shareLink(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	site, err := url.Parse(s.Config.SiteURL)
	if !store.ValidID(id) || err != nil || site.Host == r.Host {
		http.NotFound(w, r)
		return
	}
	http.Redirect(w, r, s.link(id), http.StatusFound)
}
