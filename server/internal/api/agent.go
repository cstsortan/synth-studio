package api

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"synthstudio/server/internal/agent"
	"synthstudio/server/internal/song"
	"synthstudio/server/internal/store"
	"synthstudio/server/internal/studio"
)

const (
	maxPrompt  = 2000 // characters in a request, and in each earlier message
	maxHistory = 12   // earlier messages kept
	// How long one request may take, all turns together. The proxy in front
	// (Cloud Run's request timeout) must allow at least this.
	agentTimeout = 8 * time.Minute
)

// A proxy may drop a response that is silent for too long; while the model
// thinks, the last status line is sent again this often. (A variable so that
// a test does not have to wait for it.)
var heartbeat = 20 * time.Second

// bearer is the token of an "Authorization: Bearer <token>" header.
func bearer(r *http.Request) string {
	token, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !ok {
		return ""
	}
	return strings.TrimSpace(token)
}

// resetsAt is the next midnight UTC, when everyone's daily songs are back.
func (s *Server) resetsAt() string {
	now := s.Now().UTC()
	return time.Date(now.Year(), now.Month(), now.Day()+1, 0, 0, 0, 0, time.UTC).Format(time.RFC3339)
}

// agentState tells the page whether the song maker is there, whether it is
// open (false once the day's budget is spent) and, to a signed-in visitor,
// how many songs they have left today. It only reads: nothing is booked.
func (s *Server) agentState(w http.ResponseWriter, r *http.Request) {
	open := s.Agent != nil && s.Now().Unix() >= s.closedUntil.Load()
	if open {
		// An instance that has refused nobody yet does not know how the day
		// stands: the books say whether one more song still fits
		if room, err := s.Store.Room(r.Context(), s.Config.AgentMaxMicros, s.Config.DailyCapMicros); err != nil {
			s.Log.Error("reading the spend", "err", err)
		} else {
			open = room
		}
	}
	var remaining any // null unless we know who is asking
	if token := bearer(r); token != "" {
		if uid, err := s.Auth.Verify(r.Context(), token); err == nil {
			if used, err := s.Store.Used(r.Context(), uid); err == nil {
				remaining = max(0, s.Config.DailyPerUser-used)
			} else {
				s.Log.Error("reading the allowance", "err", err)
			}
		}
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, map[string]any{
		"configured": s.Agent != nil,
		"open":       open,
		"limit":      s.Config.DailyPerUser,
		"remaining":  remaining,
		"resets_at":  s.resetsAt(),
		"mcp_url":    s.Config.MCPURL(),
	})
}

// agentFail answers a song maker request that ends before the model runs.
func (s *Server) agentFail(w http.ResponseWriter, status int, code, message string, extra ...any) {
	s.fail(w, status, code, message, append(extra, "mcp_url", s.Config.MCPURL())...)
}

// agentRun is the song maker: a request for music in, a song out.
//
// What can be known before the model runs is answered as plain JSON with a
// real status. After that the answer is a stream of JSON lines: status lines
// while the song is being made, then exactly one last line, "done" or "error".
func (s *Server) agentRun(w http.ResponseWriter, r *http.Request) {
	if s.Agent == nil {
		s.agentFail(w, http.StatusServiceUnavailable, "not_configured", "The song maker is not set up on this server.")
		return
	}
	uid, err := s.Auth.Verify(r.Context(), bearer(r))
	if err != nil {
		s.agentFail(w, http.StatusUnauthorized, "unauthenticated", "Your session has expired. Reload the page and try again.")
		return
	}
	if s.AppCheck != nil {
		if err := s.AppCheck.Check(r.Context(), r.Header.Get("X-Firebase-AppCheck")); err != nil {
			s.Log.Warn("app check failed", "err", err)
			s.agentFail(w, http.StatusUnauthorized, "app_check", "This request did not come from the studio. Reload the page and try again.")
			return
		}
	}

	var body struct {
		Prompt  string          `json:"prompt"`
		Song    json.RawMessage `json:"song"`
		History []struct {
			Role string `json:"role"`
			Text string `json:"text"`
		} `json:"history"`
	}
	if status, message := readJSON(r, &body); status != 0 {
		s.agentFail(w, status, "invalid_request", message)
		return
	}
	req := agent.Request{Prompt: strings.TrimSpace(body.Prompt)}
	if n := utf8.RuneCountInString(req.Prompt); n < 1 || n > maxPrompt {
		s.agentFail(w, http.StatusBadRequest, "invalid_request", "Say what you would like to hear, in at most 2,000 characters.")
		return
	}
	if len(body.History) > maxHistory {
		body.History = body.History[len(body.History)-maxHistory:]
	}
	for _, said := range body.History {
		if (said.Role != "user" && said.Role != "assistant") || utf8.RuneCountInString(said.Text) > maxPrompt {
			s.agentFail(w, http.StatusBadRequest, "invalid_request", `Each history entry is {"role": "user" or "assistant", "text": at most 2,000 characters}.`)
			return
		}
		req.History = append(req.History, agent.Said{Role: said.Role, Text: said.Text})
	}
	if len(body.Song) > 0 && string(body.Song) != "null" {
		current, problems := song.Parse(body.Song, studio.Catalog())
		if problems != nil {
			s.agentFail(w, http.StatusBadRequest, "invalid_request", "The current song is not valid: "+problems[0], "problems", problems)
			return
		}
		req.Song = current
	}

	// One of today's songs is taken now, and given back below if none comes
	// out. Then the day's budget: the most this request can cost is set
	// aside, and what it really cost is booked when it is over.
	limit := s.Config.DailyPerUser
	day, remaining, err := s.Store.Reserve(r.Context(), uid, limit)
	switch {
	case errors.Is(err, store.ErrLimit):
		s.agentFail(w, http.StatusTooManyRequests, "limit_user", "You have used today's "+plural(limit, "song")+". They are back at midnight UTC, or connect your own AI assistant to the studio and make as many as you like.", "limit", limit, "remaining", 0, "resets_at", s.resetsAt())
		return
	case err != nil:
		s.Log.Error("reserving a song", "err", err)
		s.agentFail(w, http.StatusServiceUnavailable, "unavailable", "That did not work on our side. Try again in a moment.")
		return
	}
	// The books are kept even if the visitor leaves mid-song.
	books, done := context.WithTimeout(context.WithoutCancel(r.Context()), agentTimeout+time.Minute)
	defer done()
	refund := func() {
		if err := s.Store.Refund(books, uid, day); err != nil {
			s.Log.Error("giving a song back", "err", err)
			return
		}
		remaining++
	}
	reserved := s.Config.AgentMaxMicros
	spendDay, err := s.Store.ReserveSpend(r.Context(), reserved, s.Config.DailyCapMicros)
	if err != nil {
		refund()
		if errors.Is(err, store.ErrCap) {
			// Closed, as far as the page is told, for ten minutes or until the
			// day ends: requests still running book less than they set aside,
			// so a little of the budget can come back.
			now := s.Now().UTC()
			midnight := time.Date(now.Year(), now.Month(), now.Day()+1, 0, 0, 0, 0, time.UTC)
			s.closedUntil.Store(min(now.Add(10*time.Minute).Unix(), midnight.Unix()))
			s.agentFail(w, http.StatusTooManyRequests, "limit_global", "The studio's song maker has made all the songs it can today. It is back at midnight UTC, or connect your own AI assistant to the studio and keep going.", "resets_at", s.resetsAt())
			return
		}
		s.Log.Error("reserving the spend", "err", err)
		s.agentFail(w, http.StatusServiceUnavailable, "unavailable", "That did not work on our side. Try again in a moment.")
		return
	}

	// From here on the answer is a stream of lines.
	out := newLines(w)
	defer out.stop()
	ctx, cancel := context.WithTimeout(r.Context(), agentTimeout)
	defer cancel()
	began := s.Now()
	res := s.Agent.Run(ctx, req, out.status)

	// What it cost instead of what was set aside. A request that was cut off
	// keeps the whole reservation: its last turn was paid for but never
	// reported, and too much on the books is the safe side.
	if !res.Aborted {
		if err := s.Store.AddSpend(books, spendDay, res.Micros-reserved); err != nil {
			s.Log.Error("booking the spend", "err", err)
		}
	}
	// No song, no charge to the visitor: unless they left, which they could
	// otherwise do over and over to have songs written for nothing.
	if res.Song == nil && r.Context().Err() == nil {
		refund()
	}
	s.Log.Info("song maker request", "code", res.Code, "song", res.Song != nil, "micros", res.Micros, "seconds", int(s.Now().Sub(began).Seconds()),
		"prompt_chars", utf8.RuneCountInString(req.Prompt), "editing", req.Song != nil)

	if res.Code != "" {
		out.last(map[string]any{"type": "error", "code": res.Code, "message": res.Message, "mcp_url": s.Config.MCPURL(), "remaining": remaining, "limit": limit})
		return
	}
	var made any
	if res.Song != nil {
		made = json.RawMessage(res.Song.Song.JSON())
	}
	out.last(map[string]any{"type": "done", "song": made, "reply": res.Reply, "remaining": remaining, "limit": limit})
}

func plural(n int, word string) string {
	if n == 1 {
		return "1 " + word
	}
	return strconv.Itoa(n) + " " + word + "s"
}

// lines writes the song maker's answer: one JSON object per line, each sent
// at once.
type lines struct {
	mu     sync.Mutex
	w      http.ResponseWriter
	rc     *http.ResponseController
	text   string // the last status line
	ticker *time.Ticker
	ended  chan struct{}
}

func newLines(w http.ResponseWriter) *lines {
	l := &lines{w: w, rc: http.NewResponseController(w), ticker: time.NewTicker(heartbeat), ended: make(chan struct{})}
	w.Header().Set("Content-Type", "application/x-ndjson")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("X-Accel-Buffering", "no") // tells a buffering proxy to pass lines on as they come
	// The server's write timeout is for ordinary answers; this one takes minutes.
	_ = l.rc.SetWriteDeadline(time.Now().Add(agentTimeout + time.Minute))
	w.WriteHeader(http.StatusOK)
	go func() {
		for {
			select {
			case <-l.ended:
				return
			case <-l.ticker.C:
				l.mu.Lock()
				if l.text != "" {
					l.write(map[string]any{"type": "status", "text": l.text})
				}
				l.mu.Unlock()
			}
		}
	}()
	return l
}

// write must be called with the lock held.
func (l *lines) write(line map[string]any) {
	enc := json.NewEncoder(l.w)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(line) // the visitor may be gone; the request goes on to settle its books
	_ = l.rc.Flush()
}

func (l *lines) status(text string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.text = text
	l.ticker.Reset(heartbeat)
	l.write(map[string]any{"type": "status", "text": text})
}

// last writes the final line; nothing is written after it.
func (l *lines) last(line map[string]any) {
	l.stop()
	l.mu.Lock()
	defer l.mu.Unlock()
	l.write(line)
}

func (l *lines) stop() {
	l.mu.Lock()
	defer l.mu.Unlock()
	select {
	case <-l.ended:
	default:
		close(l.ended)
		l.ticker.Stop()
		l.text = ""
	}
}
