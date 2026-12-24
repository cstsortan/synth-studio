package studio

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"synthstudio/server/internal/faust"
)

// fake is a compiler that knows two sources.
type fake struct{ calls int }

func (f *fake) Compile(_ context.Context, source string) (*faust.Result, error) {
	f.calls++
	switch source {
	case "good":
		return &faust.Result{OK: true, Name: "Rain", Controls: []faust.Control{{Key: "rain/density"}}, Warnings: []string{"a bit loud"}}, nil
	case "busy":
		return nil, faust.ErrBusy
	}
	return &faust.Result{Error: "undefined symbol : foo", Line: 12}, nil
}

func rainSong(source, param string) []byte {
	return []byte(`{"v":1,"title":"x","bpm":100,"sections":[{"name":"a","beats":8}],"form":["a"],"instruments":{"rain":"` + source + `"},
		"tracks":[{"name":"Rain","instrument":"rain","params":{"` + param + `":0.5},"clips":{"a":{"notes":[[0,60,4]]}}}]}`)
}

func TestCheck(t *testing.T) {
	ctx := context.Background()
	c, problems, err := Check(ctx, &fake{}, rainSong("good", "rain/density"))
	if err != nil || problems != nil || len(c.Controls["rain"]) != 1 || len(c.Warnings) != 1 || !strings.Contains(c.Warnings[0], `instruments "rain": a bit loud`) {
		t.Fatalf("good: %+v %v %v", c, problems, err)
	}
	// The compiler's error, with its line, for whoever wrote the instrument
	if _, problems, _ := Check(ctx, &fake{}, rainSong("broken", "rain/density")); len(problems) != 1 || problems[0] != `instruments "rain": line 12: undefined symbol : foo` {
		t.Fatalf("broken: %v", problems)
	}
	// A control the compiled instrument does not have
	if _, problems, _ := Check(ctx, &fake{}, rainSong("good", "rain/tone")); len(problems) != 1 || !strings.Contains(problems[0], `control "rain/tone" does not exist on instrument "rain"; it has: rain/density`) {
		t.Fatalf("control: %v", problems)
	}
	// A song that is wrong is not compiled at all
	f := &fake{}
	if _, problems, _ := Check(ctx, f, []byte(`{"v":1}`)); problems == nil || f.calls != 0 {
		t.Fatalf("format: %v, %d compiles", problems, f.calls)
	}
	// Busy is not the song's fault
	if _, problems, err := Check(ctx, &fake{}, rainSong("busy", "rain/density")); !errors.Is(err, faust.ErrBusy) || problems != nil {
		t.Fatalf("busy: %v %v", problems, err)
	}
}

func TestEditCompilesTheNewInstrument(t *testing.T) {
	ctx := context.Background()
	c, _, _ := Check(ctx, &fake{}, rainSong("good", "rain/density"))
	if _, problems, _ := Edit(ctx, &fake{}, c.Song, []byte(`{"instruments":{"rain":"broken"}}`)); len(problems) != 1 || !strings.Contains(problems[0], "line 12") {
		t.Fatalf("got %v", problems)
	}
	next, problems, err := Edit(ctx, &fake{}, c.Song, []byte(`{"bpm":80}`))
	if err != nil || problems != nil || next.Song.BPM != 80 {
		t.Fatalf("got %+v %v %v", next, problems, err)
	}
}

func TestInstrumentSong(t *testing.T) {
	for name, id := range map[string]string{"Glassy Under-Water Lead!": "glassy-under-water-lead", "": "instrument", "Kit": "instrument", "Ωmega": "mega"} {
		c, problems, err := Check(context.Background(), &fake{}, InstrumentSong(name, "good", nil))
		if err != nil || problems != nil {
			t.Fatalf("%q: %v %v", name, problems, err)
		}
		if _, ok := c.Song.Instruments[id]; !ok || len(c.Song.Tracks) != 1 {
			t.Errorf("%q: got instruments %v", name, c.Song.InstrumentIDs())
		}
	}
	// Demo notes are checked like any others
	if _, problems, _ := Check(context.Background(), &fake{}, InstrumentSong("X", "good", []byte(`[[99,60,1]]`))); problems == nil {
		t.Error("bad demo notes were accepted")
	}
}

func TestGuide(t *testing.T) {
	g := Guide()
	list, controls := Bundled()
	if len(list) == 0 {
		t.Fatal("no bundled instruments")
	}
	for _, in := range list {
		if !strings.Contains(g, "### `"+in.ID+"`") {
			t.Errorf("the guide does not list %s", in.ID)
		}
		for _, c := range controls[in.ID] {
			if !strings.Contains(g, "`"+c.Key+"`") {
				t.Errorf("the guide does not list %s of %s", c.Key, in.ID)
			}
		}
	}
	for _, want := range []string{"# Writing songs for Synth studio", "## Bundled instruments", "Drums by pitch: 36 kick", "## Example songs", `"title":"First light"`, "## Example instruments", `declare name "Glasswire";`, `declare name "Halo";`} {
		if !strings.Contains(g, want) {
			t.Errorf("the guide lacks %q", want)
		}
	}
}

// Every example song in the guide passes the whole check: the format, and
// each of its own instruments compiled and test-played by the real compiler.
// A model learns from these examples, so a broken one teaches broken songs.
func TestExamplesPassTheWholeCheck(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("node is not installed: the examples are not compiled")
	}
	if _, err := os.Stat("../../../node_modules/@grame/faustwasm"); err != nil {
		t.Skip("node_modules/@grame/faustwasm is missing (run npm ci): the examples are not compiled")
	}
	compiler := faust.Start(faust.Options{Worker: "../../faustc/worker.mjs"})
	defer compiler.Close()
	files, _ := filepath.Glob("../../../docs/examples/*.json")
	if len(files) == 0 {
		t.Fatal("no example songs found")
	}
	for _, file := range files {
		raw, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		checked, problems, err := Check(context.Background(), compiler, raw)
		if err != nil || problems != nil {
			t.Errorf("%s: %v %v", filepath.Base(file), err, problems)
			continue
		}
		for _, warning := range checked.Warnings {
			t.Logf("%s: %s", filepath.Base(file), warning)
		}
	}
}
