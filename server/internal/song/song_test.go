package song_test

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"synthstudio/server/internal/song"
	"synthstudio/server/internal/studio"
)

// The fixtures' own instrument is the guide's Rain; these are its controls.
// Here the compiler is not run, so they are given.
var rain = []string{"rain/density", "rain/tone", "room/reverb"}

// check is the whole check a song gets, with the compiler stubbed.
func check(s *song.Song, p song.Problems) (*song.Song, song.Problems) {
	if p != nil {
		return nil, p
	}
	for _, id := range s.InstrumentIDs() {
		p = append(p, s.CheckControls(id, rain)...)
	}
	if p != nil {
		return nil, p
	}
	return s, nil
}

func parse(raw json.RawMessage) (*song.Song, song.Problems) {
	return check(song.Parse(raw, studio.Catalog()))
}

type fixtures struct {
	Valid []struct {
		Name   string
		Song   json.RawMessage
		Result json.RawMessage
	}
	Invalid []struct {
		Name  string
		Song  json.RawMessage
		Error string
	}
	Edits []struct {
		Name   string
		Song   json.RawMessage
		Edit   json.RawMessage
		Result json.RawMessage
		Error  string
	}
}

// The vectors shared with the browser's implementation (src/song/format.ts).
func TestSharedFixtures(t *testing.T) {
	raw, err := os.ReadFile("../../../test/fixtures/songs.json")
	if err != nil {
		t.Fatal(err)
	}
	var f fixtures
	if err := json.Unmarshal(raw, &f); err != nil {
		t.Fatal(err)
	}
	if len(f.Valid) == 0 || len(f.Invalid) == 0 || len(f.Edits) == 0 {
		t.Fatal("the fixture file has no vectors")
	}

	for _, v := range f.Valid {
		t.Run("valid/"+v.Name, func(t *testing.T) {
			got, p := parse(v.Song)
			if p != nil {
				t.Fatalf("rejected: %v", p)
			}
			// What comes out goes back in unchanged.
			again, p := parse(got.JSON())
			if p != nil || string(again.JSON()) != string(got.JSON()) {
				t.Fatalf("the canonical form is not stable: %v\n%s\n%s", p, got.JSON(), again.JSON())
			}
			if v.Result != nil {
				want, p := parse(v.Result)
				if p != nil {
					t.Fatalf("the expected result is rejected: %v", p)
				}
				if string(got.JSON()) != string(want.JSON()) {
					t.Fatalf("got  %s\nwant %s", got.JSON(), want.JSON())
				}
			}
		})
	}

	for _, v := range f.Invalid {
		t.Run("invalid/"+v.Name, func(t *testing.T) {
			_, p := parse(v.Song)
			if p == nil {
				t.Fatal("accepted")
			}
			if !strings.Contains(p.Error(), v.Error) {
				t.Fatalf("the message does not contain %q:\n%v", v.Error, p)
			}
		})
	}

	for _, v := range f.Edits {
		t.Run("edit/"+v.Name, func(t *testing.T) {
			base, p := parse(v.Song)
			if p != nil {
				t.Fatalf("the song to edit is rejected: %v", p)
			}
			before := string(base.JSON())
			got, p := check(song.ApplyEdit(base, v.Edit, studio.Catalog()))
			if string(base.JSON()) != before {
				t.Fatal("the edit changed the song it was given")
			}
			if v.Error != "" {
				if p == nil {
					t.Fatal("accepted")
				}
				if !strings.Contains(p.Error(), v.Error) {
					t.Fatalf("the message does not contain %q:\n%v", v.Error, p)
				}
				return
			}
			if p != nil {
				t.Fatalf("rejected: %v", p)
			}
			want, p := parse(v.Result)
			if p != nil {
				t.Fatalf("the expected result is rejected: %v", p)
			}
			if string(got.JSON()) != string(want.JSON()) {
				t.Fatalf("got  %s\nwant %s", got.JSON(), want.JSON())
			}
		})
	}
}

// Every example in the guide must be a song the server accepts. Here the
// compiler is not run, so the controls of an example's own instruments are
// not checked: the studio package's tests do that, on the real compiler.
func TestExamplesAreValid(t *testing.T) {
	files, _ := filepath.Glob("../../../docs/examples/*.json")
	if len(files) == 0 {
		t.Fatal("no example songs found")
	}
	for _, file := range files {
		raw, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		if _, p := song.Parse(raw, studio.Catalog()); p != nil {
			t.Errorf("%s: %v", filepath.Base(file), p)
		}
	}
}

func TestProblemsAreSpecificAndCapped(t *testing.T) {
	_, p := song.Parse([]byte(`{"v":1,"title":"x","bpm":100,"sections":[{"name":"a","beats":8}],"form":["a"],
		"tracks":[{"name":"Lead","instrument":"glasswire","clips":{"a":{"notes":[]}}},{"name":"Bass","instrument":"bass","params":{"filter/cutof":1},"clips":{}}]}`), studio.Catalog())
	want := `tracks[1] "Bass" params: control "filter/cutof" does not exist on instrument "bass"; it has: `
	if p == nil || !strings.HasPrefix(p[0], want) || !strings.Contains(p[0], "filter/cutoff") {
		t.Fatalf("got %v", p)
	}

	// Many mistakes: the first ten, and how many more.
	notes := strings.Repeat("[99,60,1],", 30)
	_, p = song.Parse([]byte(`{"v":1,"title":"x","bpm":100,"sections":[{"name":"a","beats":8}],"form":["a"],
		"tracks":[{"name":"Lead","instrument":"glasswire","clips":{"a":{"notes":[`+strings.TrimSuffix(notes, ",")+`]}}}]}`), studio.Catalog())
	if len(p) != 11 || p[10] != "and 20 more problems" {
		t.Fatalf("got %d problems: %v", len(p), p)
	}
}

func TestEditSlipsAreReported(t *testing.T) {
	base, p := song.Parse([]byte(`{"v":1,"title":"x","bpm":100,"sections":[{"name":"a","beats":8}],"form":["a"],"tracks":[{"name":"Lead","instrument":"glasswire","clips":{}}]}`), studio.Catalog())
	if p != nil {
		t.Fatal(p)
	}
	for edit, want := range map[string]string{
		`{"removeTracks":["Lead"]}`: `no field "removeTracks"`,
		`{}`:                        "changes nothing",
		`[]`:                        "JSON object",
		`{"tracks":{}}`:             "tracks: must be a list",
	} {
		if _, p := song.ApplyEdit(base, []byte(edit), studio.Catalog()); p == nil || !strings.Contains(p.Error(), want) {
			t.Errorf("%s: got %v, want a message with %q", edit, p, want)
		}
	}
}
