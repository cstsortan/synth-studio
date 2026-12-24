// Package faust compiles instruments with the real Faust compiler: the same
// libfaust, built to WebAssembly, that the studio runs in the browser. It
// runs in a few long-lived Node processes (server/faustc/worker.mjs) that
// this package starts, feeds, times and replaces.
//
// The source comes from strangers. Before a worker sees it, Precheck refuses
// anything that could reach outside the compiler; the compiler itself runs
// inside WebAssembly, and the worker process is given none of the server's
// environment.
package faust

import (
	"bufio"
	"container/list"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf16"
)

// MaxSource is the longest source accepted, in characters as JavaScript
// counts them (the browser enforces the same number).
const MaxSource = 12000

// Control is one control of an instrument, as the compiler reports it.
// src/instruments/controls.json has the same shape.
type Control struct {
	Key     string  `json:"key"`     // what a song calls it: filter/cutoff
	Address string  `json:"address"` // where Faust has it: /Aurora/filter/cutoff
	Min     float64 `json:"min"`
	Max     float64 `json:"max"`
	Init    float64 `json:"init"`
	Step    float64 `json:"step"`
	Unit    string  `json:"unit"`
}

// Keys is the names of the controls, in order.
func Keys(controls []Control) []string {
	keys := make([]string, len(controls))
	for i, c := range controls {
		keys[i] = c.Key
	}
	return keys
}

// Result is what compiling and test-playing one instrument gave.
type Result struct {
	OK       bool      `json:"ok"`
	Name     string    `json:"name,omitempty"` // from `declare name`
	Controls []Control `json:"controls,omitempty"`
	Peak     float64   `json:"peak,omitempty"` // the level of one test note
	Warnings []string  `json:"warnings,omitempty"`
	Error    string    `json:"error,omitempty"`
	Line     int       `json:"line,omitempty"` // 1-based; 0 when the error names no line
}

// Problem is the error as one sentence, with its line when there is one.
func (r *Result) Problem() string {
	if r.Line > 0 {
		return fmt.Sprintf("line %d: %s", r.Line, r.Error)
	}
	return r.Error
}

// ErrBusy means too many instruments are waiting to be compiled. The
// request was fine; it can be sent again.
var ErrBusy = errors.New("the instrument compiler is busy; try again in a moment")

var (
	loads     = regexp.MustCompile(`\b(import|library|component)\b`)
	stdlib    = regexp.MustCompile(`^\s*\(\s*"(\d+)"\s*\)`)
	forbidden = regexp.MustCompile(`\b(soundfile|ffunction|fconstant|fvariable)\b`)
	process   = regexp.MustCompile(`\bprocess\b`)
)

// Precheck refuses a source the compiler must not be given, or that cannot
// be an instrument. It returns the reason, or "" when the source may go on.
func Precheck(source string) string {
	if n := len(utf16.Encode([]rune(source))); n > MaxSource {
		return fmt.Sprintf("the source has %d characters; at most %d are allowed", n, MaxSource)
	}
	if strings.TrimSpace(source) == "" {
		return "the source is empty"
	}
	code, strs := scan(source)

	// Files and URLs: the standard library is the only thing a source may load.
	for _, at := range loads.FindAllStringIndex(code, -1) {
		m := stdlib.FindStringSubmatch(code[at[1]:])
		if m == nil {
			return fmt.Sprintf(`%s may only be used as import("stdfaust.lib"); the standard library is all an instrument can load`, code[at[0]:at[1]])
		}
		if i, _ := strconv.Atoi(m[1]); strs[i] != "stdfaust.lib" {
			return fmt.Sprintf(`%s(%q) is not allowed; the only file an instrument can load is import("stdfaust.lib")`, code[at[0]:at[1]], strs[i])
		}
	}
	if word := forbidden.FindString(code); word != "" {
		return word + " is not allowed: an instrument cannot use sound files or foreign functions"
	}

	if !process.MatchString(code) {
		return "the source does not define process: an instrument is one voice, `process = ... ;`"
	}
	var missing []string
	for _, name := range []string{"freq", "gain", "gate"} {
		declared := regexp.MustCompile(`\b` + name + `\b`)
		found := false
		for _, s := range strs {
			found = found || declared.MatchString(s)
		}
		if !found {
			missing = append(missing, name)
		}
	}
	if missing != nil {
		return fmt.Sprintf(`the instrument does not declare %s: the notes play it through freq = hslider("freq", 440, 20, 8000, 0.01); gain = hslider("gain", 0.7, 0, 1, 0.01); gate = button("gate");`, strings.Join(missing, ", "))
	}
	return ""
}

// scan reads Faust source the way its lexer does, far enough to tell code
// from comments and strings: it returns the code with every comment gone and
// every string replaced by its number in quotes ("0", "1", ...), and the
// strings. Checks on the result cannot be fooled by a comment between two
// tokens or by a string that looks like code.
func scan(source string) (code string, strs []string) {
	var b strings.Builder
	for i := 0; i < len(source); {
		switch {
		case strings.HasPrefix(source[i:], "//"):
			end := strings.IndexByte(source[i:], '\n')
			if end < 0 {
				end = len(source) - i
			}
			i += end
			b.WriteByte(' ')
		case strings.HasPrefix(source[i:], "/*"):
			end := strings.Index(source[i+2:], "*/")
			if end < 0 {
				end = len(source) - i - 4
			}
			i += end + 4
			b.WriteByte(' ')
		case source[i] == '"':
			end := strings.IndexByte(source[i+1:], '"')
			if end < 0 {
				end = len(source) - i - 1
			}
			fmt.Fprintf(&b, `"%d"`, len(strs))
			strs = append(strs, source[i+1:i+1+end])
			i += end + 2
		default:
			b.WriteByte(source[i])
			i++
		}
	}
	return b.String(), strs
}

// Options says how to run the workers. The zero value of a field means its default.
type Options struct {
	Node    string        // the Node binary ("node")
	Worker  string        // path to worker.mjs (found by FindWorker)
	Workers int           // how many processes (2)
	Timeout time.Duration // for one instrument (15 s)
	Logger  *slog.Logger
}

// FindWorker looks for worker.mjs where a build or a checkout would have it:
// under the working directory, or beside the binary (bin/server).
func FindWorker() string {
	const rel = "server/faustc/worker.mjs"
	candidates := []string{rel}
	if exe, err := os.Executable(); err == nil {
		candidates = append(candidates, filepath.Join(filepath.Dir(exe), rel), filepath.Join(filepath.Dir(exe), "..", rel))
	}
	for _, c := range candidates {
		if _, err := os.Stat(c); err == nil {
			abs, _ := filepath.Abs(c)
			return abs
		}
	}
	return rel
}

const (
	maxWaiting = 8   // instruments waiting for a free worker before new ones are told "busy"
	cacheSize  = 256 // results kept, by the hash of the source
	// A worker is replaced after this many instruments, so that whatever the
	// compiler leaks never adds up.
	maxJobs = 200
)

// Pool is the running workers.
type Pool struct {
	o       Options
	jobs    chan *job
	closed  chan struct{}
	waiting atomic.Int32
	done    sync.WaitGroup

	mu    sync.Mutex
	order *list.List // of *entry, most recently used first
	byKey map[[32]byte]*list.Element
}

type job struct {
	source string
	key    [32]byte
	result chan *Result // of size 1: the worker never waits for the caller
}

type entry struct {
	key    [32]byte
	result *Result
}

// Start starts the workers and returns at once: they load the compiler in
// the background, so the server can listen straight away. An instrument sent
// before a worker is ready waits for it.
func Start(o Options) *Pool {
	if o.Node == "" {
		o.Node = "node"
	}
	if o.Worker == "" {
		o.Worker = FindWorker()
	}
	if o.Workers <= 0 {
		o.Workers = 2
	}
	if o.Timeout <= 0 {
		o.Timeout = 15 * time.Second
	}
	if o.Logger == nil {
		o.Logger = slog.Default()
	}
	p := &Pool{o: o, jobs: make(chan *job), closed: make(chan struct{}), order: list.New(), byKey: map[[32]byte]*list.Element{}}
	for i := 0; i < o.Workers; i++ {
		p.done.Add(1)
		go p.run(i)
	}
	return p
}

// Close stops the workers.
func (p *Pool) Close() {
	close(p.closed)
	p.done.Wait()
}

// Compile checks, compiles and test-plays an instrument. A source that is
// wrong gives a Result with OK false and the reason, which its author can
// fix; an error means the compiler could not be asked (busy, shutting down)
// and says nothing about the source.
//
// The same source is only ever compiled once: results are remembered.
func (p *Pool) Compile(ctx context.Context, source string) (*Result, error) {
	if problem := Precheck(source); problem != "" {
		return &Result{Error: problem}, nil
	}
	key := sha256.Sum256([]byte(source))
	if r := p.cached(key); r != nil {
		return r, nil
	}
	// ponytail: two requests with the same new source at the same moment both
	// compile it. Join them (singleflight) if that ever shows up in the bill.
	if p.waiting.Add(1) > maxWaiting {
		p.waiting.Add(-1)
		return nil, ErrBusy
	}
	j := &job{source: source, key: key, result: make(chan *Result, 1)}
	patience := time.NewTimer(2 * p.o.Timeout)
	defer patience.Stop()
	select {
	case p.jobs <- j:
		p.waiting.Add(-1)
	case <-patience.C:
		p.waiting.Add(-1)
		return nil, ErrBusy
	case <-ctx.Done():
		p.waiting.Add(-1)
		return nil, ctx.Err()
	case <-p.closed:
		p.waiting.Add(-1)
		return nil, ErrBusy
	}
	select {
	case r := <-j.result:
		return r, nil
	case <-ctx.Done():
		return nil, ctx.Err() // the worker finishes and remembers the result all the same
	}
}

func (p *Pool) cached(key [32]byte) *Result {
	p.mu.Lock()
	defer p.mu.Unlock()
	if el, ok := p.byKey[key]; ok {
		p.order.MoveToFront(el)
		return el.Value.(*entry).result
	}
	return nil
}

func (p *Pool) remember(key [32]byte, r *Result) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if _, ok := p.byKey[key]; ok {
		return
	}
	p.byKey[key] = p.order.PushFront(&entry{key, r})
	if p.order.Len() > cacheSize {
		last := p.order.Back()
		p.order.Remove(last)
		delete(p.byKey, last.Value.(*entry).key)
	}
}

// run keeps one worker process alive: it starts it, serves instruments with
// it, and starts another when that one has to go.
func (p *Pool) run(n int) {
	defer p.done.Done()
	wait := time.Second
	for {
		w, err := p.spawn()
		if err != nil {
			select {
			case <-p.closed: // stopped while it was starting: nothing went wrong
				return
			default:
			}
			p.o.Logger.Error("faust worker did not start", "worker", n, "err", err)
			select {
			case <-p.closed:
				return
			case <-time.After(wait):
			}
			if wait < 30*time.Second {
				wait *= 2
			}
			continue
		}
		wait = time.Second
		p.serve(w)
		w.kill()
		select {
		case <-p.closed:
			return
		default:
		}
	}
}

// serve hands instruments to one worker until it has to be replaced.
func (p *Pool) serve(w *worker) {
	for n := 0; n < maxJobs; n++ {
		select {
		case <-p.closed:
			return
		case _, alive := <-w.lines:
			if !alive {
				p.o.Logger.Warn("faust worker stopped while idle; starting another")
				return
			}
			// a line nobody asked for: ignore it
			n--
		case j := <-p.jobs:
			r, healthy := w.compile(j.source, p.o.Timeout)
			if healthy {
				p.remember(j.key, r)
			} else {
				// ponytail: a timeout or a crash is not remembered, because it may have
				// been the machine and not the source. The per-address rate limits are
				// what stops someone sending the same slow source again and again.
				p.o.Logger.Warn("faust worker replaced", "reason", r.Error)
			}
			j.result <- r
			if !healthy {
				return
			}
		}
	}
}

type worker struct {
	cmd   *exec.Cmd
	stdin io.WriteCloser
	lines chan []byte // what the process prints, line by line; closed when it ends
	next  int
}

func (p *Pool) spawn() (*worker, error) {
	cmd := exec.Command(p.o.Node, p.o.Worker)
	// The compiler gets none of the server's environment: no keys, no
	// credentials. PATH is all Node needs.
	cmd.Env = []string{"PATH=" + os.Getenv("PATH")}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	w := &worker{cmd: cmd, stdin: stdin, lines: make(chan []byte)}
	go func() {
		sc := bufio.NewScanner(stdout)
		sc.Buffer(make([]byte, 64<<10), 1<<20) // a longer line is not ours: the scan ends and the worker is replaced
		for sc.Scan() {
			w.lines <- append([]byte(nil), sc.Bytes()...)
		}
		close(w.lines)
		_ = cmd.Wait()
	}()

	// It says {"ready": true} once libfaust is loaded.
	select {
	case line, alive := <-w.lines:
		var hello struct {
			Ready bool   `json:"ready"`
			Error string `json:"error"`
		}
		if !alive || json.Unmarshal(line, &hello) != nil || !hello.Ready {
			w.kill()
			return nil, fmt.Errorf("%s %s did not load the compiler: %s", p.o.Node, p.o.Worker, hello.Error)
		}
	case <-time.After(30 * time.Second):
		w.kill()
		return nil, fmt.Errorf("%s %s did not load the compiler in 30 s", p.o.Node, p.o.Worker)
	case <-p.closed:
		w.kill()
		return nil, errors.New("shutting down")
	}
	return w, nil
}

// kill ends the process. The reading goroutine then sees the end of its
// output and reaps it; draining lets that goroutine finish.
func (w *worker) kill() {
	_ = w.stdin.Close()
	_ = w.cmd.Process.Kill()
	go func() {
		for range w.lines {
		}
	}()
}

// compile asks the worker for one instrument. healthy false means the worker
// must be replaced (it took too long, or it died); the Result then says so
// in words for the instrument's author.
func (w *worker) compile(source string, timeout time.Duration) (r *Result, healthy bool) {
	w.next++
	request, _ := json.Marshal(map[string]any{"id": w.next, "source": source})
	if _, err := w.stdin.Write(append(request, '\n')); err != nil {
		return &Result{Error: "the compiler stopped; send the instrument again"}, false
	}
	deadline := time.NewTimer(timeout)
	defer deadline.Stop()
	for {
		select {
		case line, alive := <-w.lines:
			if !alive {
				return &Result{Error: "the compiler gave up on this instrument (it crashed or ran out of memory); make the instrument simpler"}, false
			}
			var reply struct {
				ID *int `json:"id"`
				Result
			}
			if json.Unmarshal(line, &reply) != nil || reply.ID == nil || *reply.ID != w.next {
				continue // not the answer to this request
			}
			if !reply.OK && reply.Error == "" {
				reply.Error = "the compiler stopped without saying why"
			}
			if text := []rune(reply.Error); len(text) > 600 {
				reply.Error = string(text[:600]) + "..."
			}
			return &reply.Result, true
		case <-deadline.C:
			return &Result{Error: fmt.Sprintf("the instrument took more than %.0f seconds to compile and test; make it simpler (fewer copies in par or sum, shorter delay lines)", timeout.Seconds())}, false
		}
	}
}
