// Package studio is what the server knows about making music here: the
// bundled instruments, the guide a composer reads, and the full check a song
// goes through before it is accepted (the format, then the real compiler on
// each of its own instruments).
package studio

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io/fs"
	"path"
	"sort"
	"strconv"
	"strings"
	"sync"

	"synthstudio"
	"synthstudio/server/internal/faust"
	"synthstudio/server/internal/song"
)

// Instrument is one entry of src/instruments/list.json.
type Instrument struct {
	ID    string            `json:"id"`
	Name  string            `json:"name"`
	Kind  string            `json:"kind"`
	About string            `json:"about"`
	Drums map[string]string `json:"drums"` // MIDI note to drum, for a kit
}

// describe writes a control as the guide lists it: `filter/cutoff` 80..12000 (900 Hz).
func describe(c faust.Control) string {
	unit := ""
	if c.Unit != "" {
		unit = " " + c.Unit
	}
	return fmt.Sprintf("`%s` %g..%g (%g%s)", c.Key, c.Min, c.Max, c.Init, unit)
}

// Bundled reads the instruments that ship with the studio and their
// controls. An instrument whose controls are not in controls.json yet is
// still listed: its controls are then not known, and not checked.
var Bundled = sync.OnceValues(func() ([]Instrument, map[string][]faust.Control) {
	var list []Instrument
	controls := map[string][]faust.Control{}
	mustJSON("src/instruments/list.json", &list)
	mustJSON("src/instruments/controls.json", &controls)
	return list, controls
})

// Catalog is the bundled instruments as the song format wants them.
func Catalog() song.Catalog {
	list, controls := Bundled()
	cat := song.Catalog{}
	for _, in := range list {
		cat[in.ID] = nil
		if c, ok := controls[in.ID]; ok {
			cat[in.ID] = append([]string{}, faust.Keys(c)...)
		}
	}
	return cat
}

// exampleInstruments are shown whole in the guide, as good Faust to learn from.
var exampleInstruments = []string{"glasswire", "halo"}

// Guide is everything a composer needs, in one Markdown document: the song
// guide, the bundled instruments with their controls, the example songs and
// two instruments in full. The site, the MCP server and the song maker all
// read this one text. It never changes while the server runs, which is what
// lets the song maker's prompt be cached.
var Guide = sync.OnceValue(func() string {
	var b strings.Builder
	b.Write(bytes.TrimSpace(mustRead("docs/song-guide.md")))

	b.WriteString("\n\n## Bundled instruments\n\nUse these by id in a track's `instrument`. Each lists its controls as `name` lowest..highest (default, unit).\n")
	list, controls := Bundled()
	for _, in := range list {
		fmt.Fprintf(&b, "\n### `%s`: %s, %s\n\n%s\n", in.ID, in.Name, strings.ToLower(in.Kind), in.About)
		if len(in.Drums) > 0 {
			notes := make([]int, 0, len(in.Drums))
			for n := range in.Drums {
				if i, err := strconv.Atoi(n); err == nil {
					notes = append(notes, i)
				}
			}
			sort.Ints(notes)
			drums := make([]string, len(notes))
			for i, n := range notes {
				drums[i] = fmt.Sprintf("%d %s", n, in.Drums[strconv.Itoa(n)])
			}
			fmt.Fprintf(&b, "\nDrums by pitch: %s.\n", strings.Join(drums, ", "))
		}
		if c := controls[in.ID]; len(c) > 0 {
			parts := make([]string, len(c))
			for i, ctl := range c {
				parts[i] = describe(ctl)
			}
			fmt.Fprintf(&b, "\nControls: %s.\n", strings.Join(parts, ", "))
		}
	}

	b.WriteString("\n## Example songs\n")
	examples, _ := fs.Glob(synthstudio.Assets, "docs/examples/*.json")
	for _, name := range examples {
		var compact bytes.Buffer
		raw := mustRead(name)
		if err := json.Compact(&compact, raw); err != nil {
			panic(name + ": " + err.Error())
		}
		var head struct {
			Title string `json:"title"`
		}
		_ = json.Unmarshal(raw, &head)
		if head.Title == "" {
			head.Title = strings.TrimSuffix(path.Base(name), ".json")
		}
		fmt.Fprintf(&b, "\n### %s\n\n```json\n%s\n```\n", head.Title, compact.String())
	}

	b.WriteString("\n## Example instruments\n\nTwo of the bundled instruments in full, as examples of Faust that sounds good here.\n")
	for _, id := range exampleInstruments {
		fmt.Fprintf(&b, "\n### `%s`\n\n```faust\n%s\n```\n", id, bytes.TrimSpace(mustRead("src/instruments/"+id+".dsp")))
	}
	return b.String()
})

func mustRead(name string) []byte {
	raw, err := synthstudio.Assets.ReadFile(name)
	if err != nil {
		panic(err) // the file is compiled in; this is a build mistake
	}
	return raw
}

func mustJSON(name string, into any) {
	if err := json.Unmarshal(mustRead(name), into); err != nil {
		panic(name + ": " + err.Error())
	}
}
