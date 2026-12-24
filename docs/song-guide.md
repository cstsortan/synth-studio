# Writing songs for Synth studio

Synth studio plays songs with instruments written in Faust and shows the
sound as sand dancing on a vibrating plate. A song is one JSON object: the
music, and the instruments that were built for it. This guide is the whole
format, then how to write music and design sounds that are good in it.

## The song

```json
{
  "v": 1,
  "title": "Rain on tape",
  "bpm": 72,
  "key": "A minor",
  "sections": [
    { "name": "intro", "beats": 16 },
    { "name": "verse", "beats": 32 }
  ],
  "form": ["intro", "verse", "verse"],
  "instruments": {
    "rain": "declare name \"Rain\";\nimport(\"stdfaust.lib\");\n..."
  },
  "tracks": [
    {
      "name": "Keys",
      "instrument": "keys",
      "params": { "tine/tone": 0.4 },
      "gain": 0.9,
      "clips": {
        "intro": { "beats": 16, "notes": [[0, 57, 4, 70], [0, 60, 4, 62], [0, 64, 4, 66]] },
        "verse": "intro"
      }
    },
    {
      "name": "Rain",
      "instrument": "rain",
      "gain": 0.4,
      "clips": { "intro": { "notes": [[0, 60, 16, 80]] }, "verse": { "notes": [[0, 60, 32, 80]] } }
    }
  ]
}
```

- `sections` are the distinct parts of the song. `beats` is how long a part
  lasts; 4 beats are one bar.
- `form` is the order the parts are played in. Repeat a name to play it again.
- `instruments` holds the song's own instruments: Faust source by id. They
  are part of the song and travel with it. Leave it out when the song only
  uses bundled instruments.
- Each track is one instrument and what it plays in each part: `clips` maps a
  section name to a clip. A track with no clip for a section rests there.
- Instead of a clip, a section name may map to the name of another section,
  to play that section's clip again: `"verse": "intro"`.

### Clips

```json
{ "beats": 4, "notes": [[0, 36, 0.5, 112], [2.5, 36, 0.5, 96]], "ctl": [[0, "filter/cutoff", 400], [4, "filter/cutoff", 2400]] }
```

- A note is `[start, pitch, length, velocity]`. `start` and `length` are in
  beats from the start of the clip; fractions are fine (0.5 is an eighth
  note, 0.25 a sixteenth). `pitch` is a MIDI note number (60 is middle C).
  `velocity` is 1 to 127 and may be left out (90).
- `beats` is the clip's own length. A clip shorter than its section repeats
  until the section ends: a one-bar drum clip fills an eight-bar section.
  Left out, it is the length of the section.
- `ctl` is automation: `[beat, control, value]` points for one of the
  instrument's controls. The value moves in a straight line from each point
  to the next, holds after the last, and starts again when the clip repeats.
  A control with no automation in a clip sits at its value in `params`.

### Tracks

- `instrument` is the id of a bundled instrument (listed below) or of one of
  the song's own in `instruments`. Several tracks may use the same one.
- `params` sets the instrument's controls for the whole track, by the control
  names listed for the instrument, such as `"string/brightness": 0.8`.
- `gain` is the track's volume, 0 to 1.5 (1 if left out). `mute` silences it.

### Limits

| | |
| --- | --- |
| `title` | 1 to 80 characters of plain text |
| `key` | optional, up to 24 characters, for people to read |
| `bpm` | 40 to 240 |
| `sections` | 1 to 16; names unique, 1 to 24 letters, digits, spaces, `-` or `_`; `beats` a whole number from 1 to 64 |
| `form` | 1 to 64 section names; the whole song at most 300 seconds |
| `instruments` | at most 6; ids of 1 to 24 lower-case letters, digits, `-` or `_`, not the id of a bundled instrument; each source at most 12,000 characters |
| `tracks` | 1 to 12; names unique, 1 to 32 characters |
| `params` | at most 32 per track, each a number |
| clip | `beats` from 0.25 to 64; at most 512 notes and 256 automation points |
| note | `start` from 0 to less than the clip's `beats`; `pitch` a whole number 0 to 127; `length` above 0, at most 64; `velocity` 1 to 127 |
| whole song | at most 50,000 notes played, counting every repeat of every clip; at most 200,000 characters of JSON |

An instrument that no track uses is dropped from the song.

### Changing a song

An edit is an object with only what changes:

```json
{
  "bpm": 80,
  "form": ["intro", "verse", "verse", "outro"],
  "sections": [{ "name": "intro", "beats": 16 }, { "name": "verse", "beats": 32 }, { "name": "outro", "beats": 16 }],
  "instruments": { "rain": "declare name \"Rain\";\n..." },
  "tracks": [{ "name": "Drums", "instrument": "kit", "clips": { "verse": { "beats": 4, "notes": [] } } }],
  "remove_tracks": ["Pad"]
}
```

- `title`, `bpm`, `key`, `form`: the new value.
- `sections`: the complete new list of sections.
- `instruments`: each one replaces the song's instrument with that id, or is
  added. Every track that uses the id gets the new sound, so to change how a
  track sounds, send only its instrument.
- `tracks`: each one replaces the track with the same name, or is added if
  there is none. Give the whole track, with all of its clips.
- `remove_tracks`: names of tracks to delete. Naming a track that is not
  there is an error.

Tracks and instruments you do not mention stay as they are. If a section
goes away, the clips tracks had for it go with it.

## Designing an instrument

The bundled instruments cover the common ground. A sound made for the song
is often what makes it this song: a glassy underwater lead, rain on a
window, a detuned music box, a bass that growls. Design one whenever a fresh
sound would make the music better, and always when one is asked for. Each
lives in the song under its id, shows up as a track with its own knobs, and
can be played by more tracks or reshaped in a later edit.

The source is a polyphonic Faust instrument, compiled by the real Faust
compiler:

```faust
declare name "Rain";
import("stdfaust.lib");

freq = hslider("freq", 440, 20, 8000, 0.01);
gain = hslider("gain", 0.7, 0, 1, 0.01);
gate = button("gate");

density = hslider("h:[0]rain/[0]density[style:knob]", 0.5, 0, 1, 0.01);
tone    = hslider("h:[0]rain/[1]tone[style:knob][unit:Hz][scale:log]", 3000, 1500, 9000, 1);

// The drops ring four octaves above the note, so the notes tune the rain
drops = no.sparse_noise(4 + 60 * density) : fi.resonbp(min(freq * 16, 12000), 4, 1) : *(2.5);
hiss  = no.pink_noise : fi.highpass(2, 900) : fi.lowpass(2, tone) : *(8);
process = (drops + hiss) * en.asr(0.8, 1, 1.5, gate) * gain * 0.2 <: _, _;

wet = hslider("h:[1]room/[0]reverb[style:knob]", 0.3, 0, 1, 0.01);
effect = _, _ <: _, _, (re.zita_rev1_stereo(20, 200, 6000, 3, 2.5, 48000) : par(i, 2, *(wet))) :> _, _;
```

- Start with `declare name "..."` and `import("stdfaust.lib");`. No other
  imports, and no `soundfile`, `ffunction`, `fconstant` or `fvariable`.
- Declare `freq`, `gain` and `gate` exactly as above. The notes set them:
  `freq` is the note in Hz, `gain` its velocity from 0 to 1, `gate` is 1
  while the note is held.
- `process` is one voice with no inputs and one or two outputs. Up to twelve
  voices play at once, so keep a single loud note near 0.2 to 0.3 at its peak.
- The voice must fall silent after `gate` returns to 0: multiply by an
  envelope such as `en.adsre(a, d, s, r, gate)` or `en.are(a, r, gate)`.
  A voice that never goes quiet is never freed.
- An optional `effect` (two inputs, two outputs) is shared by all the voices
  of the instrument: put reverb, delay or chorus there, not in `process`.
- Every other `hslider`, `nentry`, `checkbox` or `button` becomes a knob.
  Group and order them as `"h:[0]group/[0]name[style:knob]"`, with names made
  of letters, digits and spaces; add `[unit:Hz]`, `[unit:s]`, `[scale:log]`
  where they fit. A control's name in `params` and `ctl` is its group and
  name, with spaces as underscores: `rain/density`, `string/pick_position`.
  Give an instrument three to eight knobs that matter.
- The instrument is compiled and a test note is played before the song is
  accepted. Compiler errors come back with their line numbers; so does an
  instrument that is silent, too loud, never falls quiet, or puts out
  something that is not a number. Fix the line and send it again.

### Building blocks

All from the standard library, with the arguments in the order shown.

| | |
| --- | --- |
| Oscillators | `os.osc(f)` sine, `os.sawtooth(f)`, `os.square(f)`, `os.triangle(f)`, `os.pulsetrain(f, duty)` |
| Noise | `no.noise` from -1 to 1, `no.pink_noise` with less top and about a tenth as loud, `no.sparse_noise(perSecond)` single clicks at random moments, to ring a filter with |
| Filters | `fi.lowpass(order, fc)`, `fi.highpass(order, fc)`, `fi.resonlp(fc, q, gain)`, `fi.resonhp(fc, q, gain)`, `fi.resonbp(fc, q, gain)`, `fi.dcblocker` |
| Envelopes | `en.adsre(a, d, s, r, gate)` natural curves, `en.adsr(a, d, s, r, gate)` straight lines, `en.are(a, r, gate)`, `en.asr(a, s, r, gate)`; times in seconds, `s` from 0 to 1 |
| Delay | `de.delay(maxSamples, samples)`, `de.fdelay(maxSamples, samples)`; a feedback loop is `+ ~ (de.delay(65536, n) : *(fb))` |
| Reverb | `re.zita_rev1_stereo(predelayMs, 200, 6000, lowSeconds, midSeconds, 48000)`, stereo in and out |
| Shaping | `ma.tanh(x)` soft clip, `si.smoo` to smooth a knob, `ba.midikey2hz(key)`, `ba.hz2midikey(f)`, `ma.SR`, `ma.PI` |
| Wiring | `a : b` in series, `a , b` side by side, `a <: b` split, `a :> b` mix, `a ~ b` feedback, `par(i, n, x)` n copies; `x'` is x one sample ago |

Ways to a sound:

- **Subtractive**: one or two saws or squares a few cents apart, through
  `fi.resonlp` whose cutoff an envelope opens: basses, leads, brass, pads.
- **FM**: `os.osc(freq + index * freq * ratio * os.osc(freq * ratio))`. Whole
  ratios give tuned tones (1 for electric pianos, 2 for clarinets), others
  give bells (3.5, 1.41). Let `index` fall with an envelope and rise with
  `gain`, so harder notes are brighter.
- **Plucked and struck**: a short burst of noise into a tuned delay line with
  a low-pass in the loop gives strings; a few `fi.resonbp` at fixed ratios
  hit by an impulse give bars, glass and wood.
- **Noise**: filtered noise with an envelope is wind, rain, surf, hats and
  snares. Move the filter slowly with `os.osc(0.1)` to keep it alive.
- **Width and life**: two voices detuned by 5 to 15 cents, one to each side;
  a slow `os.osc(5)` on pitch for vibrato, at a depth of a few cents; a
  little reverb in `effect`.
- Scale by `gain` so velocity matters, and let it change the tone as well as
  the level: a brighter filter or more FM for a harder note.

## Making it sound like music

- **Decide first**: tempo, key, the chords, and a form. Lo-fi and ballads sit
  at 60 to 90 bpm, house and pop at 110 to 128, drum and bass at 170. A song
  of 30 to 90 seconds with three or four sections is a good size.
- **Give each track one job**: drums, bass, chords, a melody, and at most one
  texture. Five or six tracks are plenty. Leave room: when the melody is
  busy, let the chords hold.
- **Choose the sounds for the song**: bundled instruments for the parts that
  only need to work, and one or two of the song's own for the parts that
  give it its character.
- **Keep the registers apart**: bass between 28 and 52, chords between 48 and
  72, melodies between 60 and 88. Two instruments in the same octave blur.
- **Stay in the key**, and let the bass play the root of each chord on the
  first beat of its bar.
- **Write drums as one- or two-bar clips** and let them repeat. A beat is a
  kick, a snare or clap on beats 2 and 4 (starts 1 and 3), and hats on the
  eighths or sixteenths. Then vary it: drop the kick in the intro, add a
  fill in the last bar before a new section, open the hat on an off-beat.
- **Use velocity**: accents around 110, ordinary notes around 85, ghost notes
  and hats between 45 and 70. A part where every note has the same velocity
  sounds like a machine.
- **Shape the song**: start with one or two tracks, bring the others in,
  take something away before the last section, and end on the home chord
  with a long last note or a short outro.
- **Repeat, then change one thing**: reuse a clip for the second verse
  (`"verse2": "verse"`), and write a new one only where the music changes.
- **Automation is for movement**: open a filter over eight bars into a
  chorus, or raise the reverb for an outro. One or two moving controls are
  enough.
- **Balance with `gain`**: drums and bass near 1, chords 0.6 to 0.8, textures
  0.3 to 0.5. Pads and reverb fill space quickly; keep them low.
- **Swing and feel**: for a lazy feel move off-beat notes later by 0.04 to
  0.08 beats and play them softer. Notes need not sit on the grid.
