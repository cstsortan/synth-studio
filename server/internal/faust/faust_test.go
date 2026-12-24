package faust

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"os"
	"os/exec"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"
)

const head = `declare name "Test";
import("stdfaust.lib");
freq = hslider("freq", 440, 20, 8000, 0.01);
gain = hslider("gain", 0.7, 0, 1, 0.01);
gate = button("gate");
`

func TestPrecheck(t *testing.T) {
	good := head + "process = os.osc(freq) * gain * en.adsre(0.01, 0.1, 0.5, 0.2, gate) * 0.2;\n"
	for name, c := range map[string]struct{ source, want string }{
		"good":                       {good, ""},
		"a word in a comment":        {good + "// no soundfile here\n/* import(\"x.lib\") */\n", ""},
		"a word in a label":          {good + `x = hslider("import", 0, 0, 1, 0.01);`, ""},
		"too long":                   {good + strings.Repeat(" ", MaxSource), "at most 12000"},
		"empty":                      {"  \n", "empty"},
		"another library":            {good + `import("music.lib");`, `import("music.lib") is not allowed`},
		"a URL":                      {good + `x = library("https://example.com/x.lib");`, "is not allowed"},
		"a component":                {good + `x = component("other.dsp");`, "is not allowed"},
		"a comment inside an import": {good + "import /* */ (\"evil.lib\");", "is not allowed"},
		"a string that hides code":   {good + `y = "//"; import("evil.lib");`, `import("evil.lib") is not allowed`},
		"an import with no file":     {good + "x = library(name);", "may only be used as"},
		"a sound file":               {good + `s = soundfile("x[url:{'a.wav'}]", 2);`, "soundfile is not allowed"},
		"a foreign function":         {good + `f = ffunction(float sinf(float), <math.h>, "");`, "ffunction is not allowed"},
		"a foreign constant":         {good + `c = fconstant(int x, <a.h>);`, "fconstant is not allowed"},
		"a foreign variable":         {good + `c = fvariable(int x, <a.h>);`, "fvariable is not allowed"},
		"no process":                 {head, "does not define process"},
		"no gate":                    {strings.Replace(good, `gate = button("gate");`, "gate = 1;", 1), "does not declare gate"},
		"none of the three":          {"import(\"stdfaust.lib\");\nprocess = os.osc(440);", "does not declare freq, gain, gate"},
	} {
		got := Precheck(c.source)
		if (c.want == "") != (got == "") || !strings.Contains(got, c.want) {
			t.Errorf("%s: got %q, want %q", name, got, c.want)
		}
	}
}

// start gives a pool on the real compiler, or skips: these tests need Node
// and the @grame/faustwasm package the studio itself uses.
func start(t *testing.T, o Options) *Pool {
	t.Helper()
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("node is not installed: the Faust compiler tests are skipped")
	}
	if _, err := os.Stat("../../../node_modules/@grame/faustwasm"); err != nil {
		t.Skip("node_modules/@grame/faustwasm is missing (run npm ci): the Faust compiler tests are skipped")
	}
	o.Worker = "../../faustc/worker.mjs"
	p := Start(o)
	t.Cleanup(p.Close)
	return p
}

func compile(t *testing.T, p *Pool, source string) *Result {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	r, err := p.Compile(ctx, source)
	if err != nil {
		t.Fatal(err)
	}
	return r
}

// The worker and scripts/controls.ts must agree on every bundled instrument:
// controls.json is what songs are checked against.
func TestBundledControlsMatch(t *testing.T) {
	p := start(t, Options{})
	var list []struct{ ID string }
	var want map[string][]Control
	read(t, "../../../src/instruments/list.json", &list)
	read(t, "../../../src/instruments/controls.json", &want)
	if len(list) == 0 {
		t.Fatal("list.json is empty")
	}
	for _, in := range list {
		source, err := os.ReadFile("../../../src/instruments/" + in.ID + ".dsp")
		if err != nil {
			t.Fatal(err)
		}
		r := compile(t, p, string(source))
		if !r.OK {
			t.Errorf("%s: %s", in.ID, r.Problem())
			continue
		}
		if !reflect.DeepEqual(r.Controls, want[in.ID]) {
			t.Errorf("%s: the worker's controls differ from controls.json (run npm run controls?)\n got %+v\nwant %+v", in.ID, r.Controls, want[in.ID])
		}
		if r.Name == "" || r.Peak <= 0 {
			t.Errorf("%s: name %q, peak %g", in.ID, r.Name, r.Peak)
		}
	}
}

func read(t *testing.T, file string, into any) {
	t.Helper()
	raw, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, into); err != nil {
		t.Fatal(file, err)
	}
}

func TestCompileReportsWhatIsWrong(t *testing.T) {
	p := start(t, Options{})
	env := "en.adsre(0.01, 0.1, 0.5, 0.2, gate)"
	for name, c := range map[string]struct {
		source string
		want   string
		line   int
	}{
		"an undefined symbol": {head + "\nprocess = os.osc(freq) * foo * gain * " + env + ";\n", "undefined symbol : foo", 7},
		"a broken effect":     {head + "process = os.osc(freq) * gain * 0.2 * " + env + ";\neffect = _, _ : nothere;\n", "effect: undefined symbol : nothere", 7},
		"never silent":        {head + "process = os.osc(freq) * 0.1 * (gain + gate);\n", "does not fall silent", 0},
		"too loud":            {head + "process = os.osc(freq) * 3 * gain * " + env + ";\n", "too loud", 0},
		"silent":              {head + "process = os.osc(freq) * 0.00001 * gain * " + env + ";\n", "silent", 0},
		"not a number":        {head + "process = os.osc(freq) * gain * gate : (+ ~ *(2));\n", "not a number", 0},
		"no use of gate":      {head + "process = os.osc(freq) * gain * 0.1;\n", "does not use gate", 0},
		"an input":            {head + "process = _ * os.osc(freq) * gain * " + env + ";\n", "inputs", 0},
	} {
		r := compile(t, p, c.source)
		if r.OK || !strings.Contains(r.Error, c.want) || r.Line != c.line {
			t.Errorf("%s: got ok=%v line=%d %q; want line %d and %q", name, r.OK, r.Line, r.Error, c.line, c.want)
		}
	}
}

// The guide's own example: a sound that ignores freq, with an effect.
func TestCompileRain(t *testing.T) {
	p := start(t, Options{})
	guide, err := os.ReadFile("../../../docs/song-guide.md")
	if err != nil {
		t.Fatal(err)
	}
	_, after, _ := strings.Cut(string(guide), "```faust\n")
	rain, _, _ := strings.Cut(after, "```")
	r := compile(t, p, rain)
	if !r.OK || r.Name != "Rain" || !reflect.DeepEqual(Keys(r.Controls), []string{"rain/density", "rain/tone", "room/reverb"}) {
		t.Fatalf("got %+v", r)
	}
	// The second time it comes from memory: the very same result.
	if again := compile(t, p, rain); again != r {
		t.Error("the same source was compiled twice")
	}
}

func TestSlowInstrumentIsStoppedAndTheWorkerReplaced(t *testing.T) {
	p := start(t, Options{Workers: 1, Timeout: 2 * time.Second})
	// Far more copies than can be compiled in the time given
	slow := head + "process = par(i, 3000, os.osc(freq * (i + 1)) : fi.resonlp(1000 + i, 4, 1)) :> _ * gain * gate;\n"
	began := time.Now()
	r := compile(t, p, slow)
	if r.OK || !strings.Contains(r.Error, "took more than") {
		t.Fatalf("got %+v after %s", r, time.Since(began))
	}
	// A new worker takes over
	good := head + "process = os.osc(freq) * gain * 0.2 * en.adsre(0.01, 0.1, 0.5, 0.2, gate);\n"
	if r := compile(t, p, good); !r.OK {
		t.Fatalf("after the replacement: %+v", r)
	}
	// What timed out was not remembered: it is tried again, not answered from memory
	if p.cached(sha256.Sum256([]byte(slow))) != nil {
		t.Error("a timeout was remembered")
	}
}

func TestBusyWhenTooManyWait(t *testing.T) {
	// A pool whose worker can never start: everything waits.
	p := Start(Options{Node: "/nonexistent/node", Workers: 1, Timeout: 100 * time.Millisecond})
	defer p.Close()
	good := head + "process = os.osc(freq) * gain * gate;\n"
	var wg sync.WaitGroup
	errs := make(chan error, maxWaiting+4)
	for i := 0; i < maxWaiting+4; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, err := p.Compile(context.Background(), good)
			errs <- err
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != ErrBusy {
			t.Fatalf("got %v, want ErrBusy", err)
		}
	}
}
