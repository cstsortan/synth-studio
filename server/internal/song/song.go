// Package song is the song format of docs/song-guide.md: reading a song,
// checking every limit, writing it back in one canonical form, and applying
// an edit. It knows nothing about HTTP, storage or the Faust compiler.
//
// The browser checks the same rules in src/song/format.ts, and
// test/fixtures/songs.json holds both to the same answers.
//
// Songs come from strangers and from language models, so nothing is trusted
// and every problem is reported in words that say where it is and how to fix
// it: a model reads these messages and tries again.
package song

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"sort"
	"strings"
	"unicode"
	"unicode/utf8"
)

// The limits of docs/song-guide.md, "Limits".
const (
	MaxTitle        = 80
	MaxKey          = 24
	MinBPM          = 40
	MaxBPM          = 240
	MaxSections     = 16
	MaxSectionBeats = 64
	MaxForm         = 64
	MaxSeconds      = 300
	MaxInstruments  = 6
	MaxSource       = 12000
	MaxTracks       = 12
	MaxTrackName    = 32
	MaxParams       = 32
	MinClipBeats    = 0.25
	MaxClipBeats    = 64
	MaxNotes        = 512
	MaxCtl          = 256
	MaxNoteLength   = 64
	MaxGain         = 1.5
	MaxPlayed       = 50000 // notes the song plays, counting every repeat of every clip
	MaxJSON         = 200000
	MaxControlKey   = 64

	maxProblems = 10
)

var (
	sectionName  = regexp.MustCompile(`^[A-Za-z0-9_-]([A-Za-z0-9 _-]{0,22}[A-Za-z0-9_-])?$`)
	instrumentID = regexp.MustCompile(`^[a-z0-9_-]{1,24}$`)
	controlKey   = regexp.MustCompile(`^[A-Za-z0-9_]+(/[A-Za-z0-9_]+)*$`)
)

// ValidControlKey reports whether a song may name a control this way.
func ValidControlKey(key string) bool {
	return len(key) <= MaxControlKey && controlKey.MatchString(key)
}

// Catalog is the bundled instruments: id to the names of its controls.
// A nil list means the controls are not known, and are then not checked.
type Catalog map[string][]string

type Song struct {
	V           int               `json:"v"`
	Title       string            `json:"title"`
	BPM         float64           `json:"bpm"`
	Key         string            `json:"key,omitempty"`
	Sections    []Section         `json:"sections"`
	Form        []string          `json:"form"`
	Instruments map[string]string `json:"instruments,omitempty"`
	Tracks      []Track           `json:"tracks"`
}

type Section struct {
	Name  string `json:"name"`
	Beats int    `json:"beats"`
}

type Track struct {
	Name       string             `json:"name"`
	Instrument string             `json:"instrument"`
	Params     map[string]float64 `json:"params,omitempty"`
	Gain       *float64           `json:"gain,omitempty"`
	Mute       bool               `json:"mute,omitempty"`
	Clips      map[string]ClipRef `json:"clips"`
}

// ClipRef is what a track has for one section: a clip, or the name of
// another section whose clip is played again.
type ClipRef struct {
	Alias string
	Clip  *Clip
}

func (c ClipRef) MarshalJSON() ([]byte, error) {
	if c.Clip == nil {
		return marshal(c.Alias), nil
	}
	return marshal(c.Clip), nil
}

type Clip struct {
	Beats float64    `json:"beats,omitempty"`
	Notes []Note     `json:"notes"`
	Ctl   []CtlPoint `json:"ctl,omitempty"`
}

// Note is written [start, pitch, length] or [start, pitch, length, velocity].
type Note struct {
	Start    float64
	Pitch    int
	Length   float64
	Velocity int // 0: left out, the player uses 90
}

func (n Note) MarshalJSON() ([]byte, error) {
	if n.Velocity == 0 {
		return json.Marshal([]any{n.Start, n.Pitch, n.Length})
	}
	return json.Marshal([]any{n.Start, n.Pitch, n.Length, n.Velocity})
}

// CtlPoint is written [beat, control, value].
type CtlPoint struct {
	Beat  float64
	Key   string
	Value float64
}

func (p CtlPoint) MarshalJSON() ([]byte, error) {
	return json.Marshal([]any{p.Beat, p.Key, p.Value})
}

// Problems is everything wrong with a song, one sentence each.
type Problems []string

func (p Problems) Error() string { return strings.Join(p, "\n") }

// JSON is the canonical form of the song: what is stored and sent.
func (s *Song) JSON() []byte { return marshal(s) }

func marshal(v any) []byte {
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false) // Faust source is full of < and >; \u003c would only make it longer
	if err := enc.Encode(v); err != nil {
		panic(err) // only plain values are ever passed; this cannot fail
	}
	return bytes.TrimRight(b.Bytes(), "\n")
}

// Seconds is how long the song plays.
func (s *Song) Seconds() float64 {
	beats := map[string]int{}
	for _, sec := range s.Sections {
		beats[sec.Name] = sec.Beats
	}
	total := 0
	for _, name := range s.Form {
		total += beats[name]
	}
	return float64(total) * 60 / s.BPM
}

// Summary is one line a person can read.
func (s *Song) Summary() string {
	names := make([]string, len(s.Tracks))
	for i, t := range s.Tracks {
		names[i] = t.Name
	}
	key := ""
	if s.Key != "" {
		key = ", " + s.Key
	}
	return fmt.Sprintf("%q: %g bpm%s, %.0f seconds, %d tracks (%s)", s.Title, s.BPM, key, s.Seconds(), len(s.Tracks), strings.Join(names, ", "))
}

// InstrumentIDs is the song's own instruments, in a fixed order.
func (s *Song) InstrumentIDs() []string { return sortedKeys(s.Instruments) }

// CheckControls checks the params and automation of every track that plays
// the song's own instrument id against the controls the compiler found on it.
// Parse cannot do this: it does not compile.
func (s *Song) CheckControls(id string, keys []string) Problems {
	if keys == nil {
		keys = []string{} // nil would mean "not known"; here it is known to have none
	}
	var c checker
	for i := range s.Tracks {
		t := &s.Tracks[i]
		if t.Instrument != id {
			continue
		}
		at := fmt.Sprintf("tracks[%d] %q", i, t.Name)
		for _, key := range sortedKeys(t.Params) {
			c.control(at+" params", key, id, keys)
		}
		for _, sec := range sortedKeys(t.Clips) {
			if clip := t.Clips[sec].Clip; clip != nil {
				seen := map[string]bool{}
				for _, p := range clip.Ctl {
					if !seen[p.Key] {
						seen[p.Key] = true
						c.control(fmt.Sprintf("%s clip %q ctl", at, sec), p.Key, id, keys)
					}
				}
			}
		}
	}
	return c.problems()
}

// Parse reads a song and checks it against every limit of the guide. The
// song it returns is normalised: unknown fields gone, the title plain text,
// notes in time order, instruments no track uses dropped. The controls of
// the song's own instruments are only checked for their spelling here; see
// CheckControls.
func Parse(raw []byte, cat Catalog) (*Song, Problems) {
	var v any
	if err := json.Unmarshal(raw, &v); err != nil {
		return nil, Problems{"the song is not valid JSON: " + err.Error()}
	}
	root, ok := v.(map[string]any)
	if !ok {
		return nil, Problems{`the song must be a JSON object: {"v": 1, "title": ..., "bpm": ..., "sections": [...], "form": [...], "tracks": [...]}`}
	}
	var c checker
	s := c.song(root, cat)
	if len(c.list) == 0 {
		if len(s.Instruments) > MaxInstruments {
			c.add("instruments: the song has %d instruments of its own; at most %d are allowed (let more tracks share one, or use bundled instruments)", len(s.Instruments), MaxInstruments)
		} else if n := units(string(s.JSON())); n > MaxJSON {
			c.add("the song is %d characters of JSON; at most %d are allowed", n, MaxJSON)
		}
	}
	if p := c.problems(); p != nil {
		return nil, p
	}
	return s, nil
}

// checker collects problems, and stops writing them down after the first
// few: ten are enough to fix, and a model does not need two hundred.
type checker struct {
	list []string
	more int
}

func (c *checker) add(format string, a ...any) {
	if len(c.list) < maxProblems {
		c.list = append(c.list, fmt.Sprintf(format, a...))
	} else {
		c.more++
	}
}

func (c *checker) problems() Problems {
	if len(c.list) == 0 {
		return nil
	}
	if c.more > 0 {
		return append(Problems(c.list), fmt.Sprintf("and %d more problems", c.more))
	}
	return Problems(c.list)
}

// control reports a control the instrument does not have. keys nil: not known.
func (c *checker) control(where, key, instrument string, keys []string) {
	if keys == nil {
		return
	}
	for _, k := range keys {
		if k == key {
			return
		}
	}
	has := "none"
	if len(keys) > 0 {
		has = strings.Join(keys, ", ")
	}
	c.add("%s: control %q does not exist on instrument %q; it has: %s", where, key, instrument, has)
}

func (c *checker) song(root map[string]any, cat Catalog) *Song {
	s := &Song{V: 1}
	if root["v"] != float64(1) {
		c.add(`v: must be 1, the version of the format ("v": 1)`)
	}

	if title, ok := root["title"].(string); ok {
		s.Title = plain(title)
	}
	if n := utf8.RuneCountInString(s.Title); n < 1 || n > MaxTitle {
		c.add("title: must be 1 to %d characters of plain text", MaxTitle)
	}

	bpm, ok := root["bpm"].(float64)
	if !ok || bpm < MinBPM || bpm > MaxBPM {
		c.add("bpm: must be a number from %d to %d", MinBPM, MaxBPM)
		bpm = 0
	}
	s.BPM = bpm

	if v, present := root["key"]; present {
		key, ok := v.(string)
		if s.Key = plain(key); !ok || utf8.RuneCountInString(s.Key) > MaxKey {
			c.add(`key: must be text of at most %d characters, such as "A minor"`, MaxKey)
		}
	}

	beats := map[string]int{} // section name to its length
	sections, ok := root["sections"].([]any)
	if !ok || len(sections) < 1 || len(sections) > MaxSections {
		c.add(`sections: must be a list of 1 to %d sections, each {"name": ..., "beats": ...}`, MaxSections)
		sections = nil
	}
	for i, v := range sections {
		m, _ := v.(map[string]any)
		name, _ := m["name"].(string)
		n, isNumber := m["beats"].(float64)
		switch {
		case !sectionName.MatchString(name):
			c.add("sections[%d]: a section name must be 1 to 24 letters, digits, spaces, - or _, with no space at either end (got %s)", i, show(m["name"]))
			continue
		case beats[name] != 0:
			c.add("sections[%d] %q: there are two sections with this name; give each part its own name and repeat it in form", i, name)
			continue
		case !isNumber || n != math.Trunc(n) || n < 1 || n > MaxSectionBeats:
			c.add("sections[%d] %q: beats must be a whole number from 1 to %d (4 beats are one bar)", i, name, MaxSectionBeats)
			n = 1 // keep the name known, so that the form and the clips are not reported as well
		}
		beats[name] = int(n)
		s.Sections = append(s.Sections, Section{Name: name, Beats: int(n)})
	}
	names := make([]string, len(s.Sections))
	for i, sec := range s.Sections {
		names[i] = sec.Name
	}
	known := strings.Join(names, ", ")

	form, ok := root["form"].([]any)
	if !ok || len(form) < 1 || len(form) > MaxForm {
		c.add("form: must be a list of 1 to %d section names, in the order they are played", MaxForm)
		form = nil
	}
	for i, v := range form {
		name, _ := v.(string)
		if beats[name] == 0 {
			c.add("form[%d]: there is no section %s; the sections are: %s", i, show(v), known)
			continue
		}
		s.Form = append(s.Form, name)
	}
	if s.BPM > 0 {
		if secs := s.Seconds(); secs > MaxSeconds {
			c.add("form: the song lasts %.0f seconds; at most %d seconds are allowed (shorten the form or raise the bpm)", secs, MaxSeconds)
		}
	}

	sources := map[string]string{}
	if v, present := root["instruments"]; present {
		m, ok := v.(map[string]any)
		if !ok {
			c.add(`instruments: must be an object of Faust source by id: {"rain": "declare name ..."}`)
		}
		for _, id := range sortedKeys(m) {
			source, isString := m[id].(string)
			_, bundled := cat[id]
			switch {
			case !instrumentID.MatchString(id):
				c.add("instruments %q: an instrument id must be 1 to 24 lower-case letters, digits, - or _", id)
				continue
			case bundled:
				c.add("instruments %q: this is the id of a bundled instrument; give the song's own instrument another id", id)
				continue
			case !isString || strings.TrimSpace(source) == "":
				c.add("instruments %q: must be the Faust source of the instrument, as text", id)
				source = ""
			case units(source) > MaxSource:
				c.add("instruments %q: the source has %d characters; at most %d are allowed", id, units(source), MaxSource)
				source = ""
			}
			sources[id] = source // "": known but faulty, so that tracks which use it are not reported as well
		}
	}

	tracks, ok := root["tracks"].([]any)
	if !ok || len(tracks) < 1 || len(tracks) > MaxTracks {
		c.add("tracks: must be a list of 1 to %d tracks", MaxTracks)
		tracks = nil
	}
	seen := map[string]bool{}
	used := map[string]bool{}
	for i, v := range tracks {
		m, ok := v.(map[string]any)
		if !ok {
			c.add(`tracks[%d]: must be an object {"name": ..., "instrument": ..., "clips": {...}}`, i)
			continue
		}
		name, _ := m["name"].(string)
		name = plain(name)
		if n := utf8.RuneCountInString(name); n < 1 || n > MaxTrackName {
			c.add("tracks[%d]: track name must be 1 to %d characters", i, MaxTrackName)
			continue
		}
		if seen[name] {
			c.add("tracks[%d] %q: there are two tracks with this name; names must differ", i, name)
			continue
		}
		seen[name] = true
		t, ok := c.track(fmt.Sprintf("tracks[%d] %q", i, name), m, cat, sources, beats, known)
		if !ok {
			continue
		}
		t.Name = name
		used[t.Instrument] = true
		s.Tracks = append(s.Tracks, t)
	}

	// Every repeat of every clip, added up: a short clip in a long song is many notes.
	played := 0
	for _, t := range s.Tracks {
		for _, name := range s.Form {
			ref := t.Clips[name]
			if ref.Clip == nil {
				ref = t.Clips[ref.Alias]
			}
			if clip := ref.Clip; clip != nil {
				length := float64(beats[name])
				if clip.Beats > 0 {
					length = clip.Beats
				}
				played += len(clip.Notes) * int(math.Ceil(float64(beats[name])/length))
			}
		}
	}
	if played > MaxPlayed {
		c.add("the song plays %d notes once its clips repeat; at most %d are allowed", played, MaxPlayed)
	}

	// An instrument that no track uses is dropped.
	for id, source := range sources {
		if used[id] {
			if s.Instruments == nil {
				s.Instruments = map[string]string{}
			}
			s.Instruments[id] = source
		}
	}
	return s
}

func (c *checker) track(at string, m map[string]any, cat Catalog, sources map[string]string, beats map[string]int, sections string) (Track, bool) {
	t := Track{Clips: map[string]ClipRef{}}
	t.Instrument, _ = m["instrument"].(string)
	keys, bundled := cat[t.Instrument]
	if _, own := sources[t.Instrument]; own {
		keys = nil // checked by CheckControls, once it has been compiled
	} else if !bundled {
		own := ""
		if len(sources) > 0 {
			own = "; in this song: " + strings.Join(sortedKeys(sources), ", ")
		}
		c.add("%s: there is no instrument %s; bundled: %s%s", at, show(m["instrument"]), strings.Join(sortedKeys(cat), ", "), own)
		return t, false
	}

	if v, present := m["params"]; present {
		params, ok := v.(map[string]any)
		if !ok || len(params) > MaxParams {
			c.add("%s: params must be an object of at most %d numbers by control name", at, MaxParams)
			params = nil
		}
		for _, key := range sortedKeys(params) {
			value, isNumber := params[key].(float64)
			switch {
			case !ValidControlKey(key):
				c.add(`%s params: %q is not the name of a control; they look like "filter/cutoff"`, at, key)
			case !isNumber:
				c.add("%s params: %q must be a number", at, key)
			default:
				c.control(at+" params", key, t.Instrument, keys)
				if t.Params == nil {
					t.Params = map[string]float64{}
				}
				t.Params[key] = value
			}
		}
	}

	if v, present := m["gain"]; present {
		gain, ok := v.(float64)
		if !ok || gain < 0 || gain > MaxGain {
			c.add("%s: gain must be a number from 0 to %g", at, MaxGain)
		} else {
			t.Gain = &gain
		}
	}
	if v, present := m["mute"]; present {
		mute, ok := v.(bool)
		if !ok {
			c.add("%s: mute must be true or false", at)
		}
		t.Mute = mute
	}

	clips, ok := m["clips"].(map[string]any)
	if !ok {
		c.add(`%s: clips must be an object of clips by section name ({} for a track that plays nothing yet)`, at)
		return t, false
	}
	aliases := map[string]string{}
	for _, sec := range sortedKeys(clips) {
		where := fmt.Sprintf("%s clip %q", at, sec)
		if beats[sec] == 0 {
			c.add("%s: there is no section %q; the sections are: %s", where, sec, sections)
			continue
		}
		switch v := clips[sec].(type) {
		case string:
			aliases[sec] = v
		case map[string]any:
			t.Clips[sec] = ClipRef{Clip: c.clip(where, v, beats[sec], t.Instrument, keys)}
		default:
			c.add(`%s: must be a clip {"notes": [...]}, or the name of the section whose clip plays here`, where)
		}
	}
	// A name must lead to a clip, not to another name.
	for _, sec := range sortedKeys(aliases) {
		target := aliases[sec]
		if _, isClip := clips[target].(map[string]any); !isClip || beats[target] == 0 {
			c.add("%s clip %q: %q must name a section this track has a clip of its own for", at, sec, target)
			continue
		}
		t.Clips[sec] = ClipRef{Alias: target}
	}
	return t, true
}

func (c *checker) clip(where string, m map[string]any, sectionBeats int, instrument string, keys []string) *Clip {
	clip := &Clip{Notes: []Note{}}
	length := float64(sectionBeats)
	if v, present := m["beats"]; present {
		b, ok := v.(float64)
		if !ok || b < MinClipBeats || b > MaxClipBeats {
			c.add("%s: beats must be a number from %g to %d", where, MinClipBeats, MaxClipBeats)
			return clip
		}
		clip.Beats, length = b, b
	}

	notes, ok := m["notes"].([]any)
	if !ok || len(notes) > MaxNotes {
		c.add("%s: notes must be a list of at most %d notes, each [start, pitch, length, velocity] (split a longer part over sections, or use a short clip that repeats)", where, MaxNotes)
		return clip
	}
	for i, v := range notes {
		n, _ := v.([]any)
		if len(n) < 3 || len(n) > 4 {
			c.add("%s note %d: must be [start, pitch, length] or [start, pitch, length, velocity]", where, i)
			continue
		}
		start, okStart := n[0].(float64)
		pitch, okPitch := n[1].(float64)
		long, okLength := n[2].(float64)
		note := Note{Start: start, Pitch: int(pitch), Length: long}
		switch {
		case !okStart || start < 0 || start >= length:
			c.add("%s note %d: start %s must be from 0 to less than the clip's %g beats", where, i, show(n[0]), length)
			continue
		case !okPitch || pitch != math.Trunc(pitch) || pitch < 0 || pitch > 127:
			c.add("%s note %d: pitch %s must be a whole MIDI note number from 0 to 127", where, i, show(n[1]))
			continue
		case !okLength || long <= 0 || long > MaxNoteLength:
			c.add("%s note %d: length %s must be above 0 and at most %d beats", where, i, show(n[2]), MaxNoteLength)
			continue
		}
		if len(n) == 4 {
			velocity, ok := n[3].(float64)
			if !ok || velocity < 1 || velocity > 127 {
				c.add("%s note %d: velocity %s must be from 1 to 127", where, i, show(n[3]))
				continue
			}
			note.Velocity = int(math.Round(velocity))
		}
		clip.Notes = append(clip.Notes, note)
	}
	sort.SliceStable(clip.Notes, func(a, b int) bool {
		if clip.Notes[a].Start != clip.Notes[b].Start {
			return clip.Notes[a].Start < clip.Notes[b].Start
		}
		return clip.Notes[a].Pitch < clip.Notes[b].Pitch
	})

	if v, present := m["ctl"]; present {
		ctl, ok := v.([]any)
		if !ok || len(ctl) > MaxCtl {
			c.add("%s: ctl must be a list of at most %d points, each [beat, control, value]", where, MaxCtl)
			return clip
		}
		checked := map[string]bool{}
		for i, v := range ctl {
			p, _ := v.([]any)
			if len(p) != 3 {
				c.add("%s ctl %d: must be [beat, control, value]", where, i)
				continue
			}
			beat, okBeat := p[0].(float64)
			key, okKey := p[1].(string)
			value, okValue := p[2].(float64)
			switch {
			case !okBeat || beat < 0 || beat > length:
				c.add("%s ctl %d: beat %s must be from 0 to the clip's %g beats", where, i, show(p[0]), length)
			case !okKey || !ValidControlKey(key):
				c.add(`%s ctl %d: %s is not the name of a control; they look like "filter/cutoff"`, where, i, show(p[1]))
			case !okValue:
				c.add("%s ctl %d: value must be a number", where, i)
			default:
				if !checked[key] {
					checked[key] = true
					c.control(where+" ctl", key, instrument, keys)
				}
				clip.Ctl = append(clip.Ctl, CtlPoint{Beat: beat, Key: key, Value: value})
			}
		}
		// Stable: points on the same beat keep the order they were given in.
		sort.SliceStable(clip.Ctl, func(a, b int) bool { return clip.Ctl[a].Beat < clip.Ctl[b].Beat })
	}
	return clip
}

// editFields is what an edit may hold.
const editFields = "title, bpm, key, form, sections, instruments, tracks, remove_tracks"

// ApplyEdit changes a song as docs/song-guide.md, "Changing a song", says,
// and checks the result. The song given is not modified.
func ApplyEdit(current *Song, edit []byte, cat Catalog) (*Song, Problems) {
	var v any
	if err := json.Unmarshal(edit, &v); err != nil {
		return nil, Problems{"the edit is not valid JSON: " + err.Error()}
	}
	patch, ok := v.(map[string]any)
	if !ok {
		return nil, Problems{"the edit must be a JSON object with only what changes: " + editFields}
	}
	var base map[string]any
	if err := json.Unmarshal(current.JSON(), &base); err != nil {
		panic(err) // it was written by JSON() a line ago
	}

	// A field we do not know is a slip (removeTracks, add_tracks): saying so
	// is kinder than accepting an edit that then changes nothing.
	var c checker
	for _, field := range sortedKeys(patch) {
		if !strings.Contains(", "+editFields+",", ", "+field+",") {
			c.add("the edit has no field %q; it takes: %s", field, editFields)
		}
	}
	if len(patch) == 0 {
		c.add("the edit changes nothing; give at least one of: %s", editFields)
	}

	for _, field := range []string{"title", "bpm", "form", "sections"} {
		if value, present := patch[field]; present {
			base[field] = value
		}
	}
	if value, present := patch["key"]; present {
		if value == "" {
			delete(base, "key")
		} else {
			base["key"] = value
		}
	}
	if value, present := patch["instruments"]; present {
		sources, ok := value.(map[string]any)
		if !ok {
			c.add("instruments: must be an object of Faust source by id")
		}
		own, _ := base["instruments"].(map[string]any)
		if own == nil {
			own = map[string]any{}
		}
		for id, source := range sources {
			own[id] = source
		}
		base["instruments"] = own
	}

	tracks, _ := base["tracks"].([]any)
	if value, present := patch["remove_tracks"]; present {
		list, ok := value.([]any)
		if !ok {
			c.add("remove_tracks: must be a list of track names")
		}
		for _, n := range list {
			name, _ := n.(string)
			at := indexOfTrack(tracks, name)
			if at < 0 {
				c.add("remove_tracks: there is no track %s; the tracks are: %s", show(n), strings.Join(trackNames(tracks), ", "))
				continue
			}
			tracks = append(tracks[:at:at], tracks[at+1:]...)
		}
	}
	given := map[string]bool{} // tracks this edit gives whole: they are checked as they stand
	if value, present := patch["tracks"]; present {
		list, ok := value.([]any)
		if !ok {
			c.add("tracks: must be a list of whole tracks; each replaces the track with the same name, or is added")
		}
		for i, t := range list {
			m, _ := t.(map[string]any)
			name, _ := m["name"].(string)
			if name = plain(name); name == "" {
				c.add("tracks[%d] of the edit: must be a whole track, with its name", i)
				continue
			}
			given[name] = true
			if at := indexOfTrack(tracks, name); at >= 0 {
				tracks[at] = t
			} else {
				tracks = append(tracks, t)
			}
		}
	}
	base["tracks"] = tracks
	if p := c.problems(); p != nil {
		return nil, p
	}

	// Clips of sections that are gone go with them, and so do clips that
	// played one of those again. Only on tracks the edit left alone: a track
	// the edit gives is checked as it stands, so a slip in it is reported.
	exists := map[string]bool{}
	if sections, ok := base["sections"].([]any); ok {
		for _, sec := range sections {
			m, _ := sec.(map[string]any)
			if name, ok := m["name"].(string); ok {
				exists[name] = true
			}
		}
	}
	for _, t := range tracks {
		m, _ := t.(map[string]any)
		name, _ := m["name"].(string)
		clips, _ := m["clips"].(map[string]any)
		if given[plain(name)] {
			continue
		}
		for sec := range clips {
			if !exists[sec] {
				delete(clips, sec)
			}
		}
		for sec, clip := range clips {
			if target, isAlias := clip.(string); isAlias {
				if _, isClip := clips[target].(map[string]any); !isClip {
					delete(clips, sec)
				}
			}
		}
	}
	return Parse(marshal(base), cat)
}

func indexOfTrack(tracks []any, name string) int {
	for i, t := range tracks {
		m, _ := t.(map[string]any)
		if n, _ := m["name"].(string); plain(n) == name {
			return i
		}
	}
	return -1
}

func trackNames(tracks []any) []string {
	names := []string{}
	for _, t := range tracks {
		m, _ := t.(map[string]any)
		if n, ok := m["name"].(string); ok {
			names = append(names, n)
		}
	}
	return names
}

// plain makes text a person typed safe to show anywhere: one line, no
// control or format characters, no angle brackets. The order is the one
// src/song/format.ts uses: white space to spaces first, then the removals,
// then runs of spaces to one.
func plain(s string) string {
	s = strings.Map(func(r rune) rune {
		switch {
		case r == '\uFEFF' || (unicode.IsSpace(r) && r != '\u0085'): // what JavaScript calls white space
			return ' '
		case unicode.Is(unicode.Cc, r), unicode.Is(unicode.Cf, r), r == '<', r == '>':
			return -1
		}
		return r
	}, s)
	return strings.Join(strings.Fields(s), " ")
}

// units counts characters as JavaScript does (UTF-16), so that the browser
// and the server agree on what "12,000 characters" is.
func units(s string) int {
	n := 0
	for _, r := range s {
		n++
		if r >= 0x10000 {
			n++
		}
	}
	return n
}

// show writes a value as the JSON it came as, for use in a message.
func show(v any) string {
	text := []rune(string(marshal(v)))
	if len(text) > 60 {
		return string(text[:60]) + "..."
	}
	return string(text)
}

func sortedKeys[V any](m map[string]V) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}
