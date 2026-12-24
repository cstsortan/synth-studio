package studio

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"

	"synthstudio/server/internal/faust"
	"synthstudio/server/internal/song"
)

// Compiler is the Faust compiler, as a check needs it. *faust.Pool is one.
type Compiler interface {
	Compile(ctx context.Context, source string) (*faust.Result, error)
}

// Checked is a song that passed every check.
type Checked struct {
	Song     *song.Song
	Warnings []string                   // things worth fixing that do not stop the song
	Controls map[string][]faust.Control // of the song's own instruments, by id
}

// Check is the whole check a song goes through before it is accepted: the
// format and its limits, then the real compiler and a test note for each of
// the song's own instruments, then that the song only sets controls those
// instruments have.
//
// Problems are for whoever wrote the song to fix. The error is not about the
// song: the compiler could not be asked (busy, or the request ended).
func Check(ctx context.Context, c Compiler, raw []byte) (*Checked, song.Problems, error) {
	s, problems := song.Parse(raw, Catalog())
	if problems != nil {
		return nil, problems, nil
	}
	return compile(ctx, c, s)
}

// Edit applies an edit to a song (see "Changing a song" in the guide) and
// checks the result as Check does.
func Edit(ctx context.Context, c Compiler, current *song.Song, edit []byte) (*Checked, song.Problems, error) {
	s, problems := song.ApplyEdit(current, edit, Catalog())
	if problems != nil {
		return nil, problems, nil
	}
	return compile(ctx, c, s)
}

func compile(ctx context.Context, c Compiler, s *song.Song) (*Checked, song.Problems, error) {
	out := &Checked{Song: s, Controls: map[string][]faust.Control{}}
	var problems song.Problems
	// ponytail: one instrument after the other. A song has at most six and a
	// compiled one is remembered, so this is seconds at worst; compile them
	// side by side if songs with many new instruments turn out to be common.
	for _, id := range s.InstrumentIDs() {
		r, err := c.Compile(ctx, s.Instruments[id])
		if err != nil {
			return nil, nil, err
		}
		if !r.OK {
			problems = append(problems, fmt.Sprintf("instruments %q: %s", id, r.Problem()))
			continue
		}
		out.Controls[id] = r.Controls
		for _, w := range r.Warnings {
			out.Warnings = append(out.Warnings, fmt.Sprintf("instruments %q: %s", id, w))
		}
		problems = append(problems, s.CheckControls(id, faust.Keys(r.Controls))...)
	}
	if problems != nil {
		return nil, problems, nil
	}
	return out, nil, nil
}

var notID = regexp.MustCompile(`[^a-z0-9_-]+`)

// InstrumentSong wraps one instrument in the smallest song that plays it:
// one track, one 16-beat section, with the demo notes given or a default
// arpeggio. It is how a lone instrument is stored and shared. The result is
// raw JSON, still to be checked.
func InstrumentSong(name, source string, demo json.RawMessage) []byte {
	if name = strings.TrimSpace(name); name == "" {
		name = "Instrument"
	}
	id := strings.Trim(notID.ReplaceAllString(strings.ToLower(name), "-"), "-")
	if len(id) > 24 {
		id = strings.Trim(id[:24], "-")
	}
	if _, bundled := Catalog()[id]; bundled || id == "" {
		id = "instrument"
	}
	if len(demo) == 0 || string(demo) == "null" {
		// Up and down a minor chord, then the chord held: enough to hear attack, sustain and release
		demo = json.RawMessage(`[[0,57,1,96],[1,60,1,80],[2,64,1,84],[3,69,1,100],[4,72,1,88],[5,69,1,76],[6,64,1,80],[7,60,1,84],[8,45,4,92],[8,57,4,76],[8,60,4,72],[8,64,4,76],[12,52,0.5,100],[12.5,57,0.5,70],[13,60,0.5,84],[13.5,64,0.5,70],[14,69,2,104]]`)
	}
	raw, _ := json.Marshal(map[string]any{
		"v": 1, "title": name, "bpm": 96,
		"sections":    []map[string]any{{"name": "demo", "beats": 16}},
		"form":        []string{"demo"},
		"instruments": map[string]string{id: source},
		"tracks":      []map[string]any{{"name": name, "instrument": id, "clips": map[string]any{"demo": map[string]any{"notes": demo}}}},
	})
	return raw
}
