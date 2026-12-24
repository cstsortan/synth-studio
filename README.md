# Synth studio

Make a song in the browser and watch the sound move sand on a plate.

Ask for a song in a sentence, or play one in yourself and layer tracks. Every
instrument is a few dozen lines of [Faust](https://faust.grame.fr), compiled
to WebAssembly in the page, and you can open and edit any of them while it
plays. A finished song can be downloaded as audio or as an upright video of
the sand, and shared by link.

**Try it: <https://synth-studio.tsortanidis.app>**. Nothing to install, no
account.

![The studio on a desktop, playing the starter song "Night drive": the prompt box and the tracks on the left, the plate of sand on the right, the selected track's knobs and the piano keys below. ](docs/studio.jpg)

<p>
  <img src="docs/phone.jpg" width="270" alt="The live site on a phone, playing Night drive: the prompt box, the plate of sand with Stop under it, the transport buttons and one octave of piano keys.">
  <img src="docs/video.jpg" width="270" alt="One picture of a downloaded video: the plate of sand, the spectrum, the song's title and the site's address.">
</p>

## What you can do

- **Ask for a song.** "a slow lo-fi beat with rain and a sad piano". The song
  maker picks a tempo, a key and a form, writes the tracks, and designs a new
  instrument when the song wants a sound that does not exist yet. Ask again
  to change it: "make the drums busier", "give the lead a glassy underwater
  sound". On the live site each visitor gets 5 songs or changes a day.
- **Play it in.** Pick a track, press **Record**, and play after the count of
  four: on the piano keys, on the computer keyboard (`A` to `;` are the white
  keys, `W E T Y U O P` the black ones, `Z` and `X` move an octave), or on a
  MIDI keyboard. The section loops and what you play stays. **Snap** puts
  notes on the nearest quarter of a beat, **Click** is a metronome.
- **Arrange it.** A song is sections (verse, chorus) played in an order.
  Tracks have mute, solo and volume. Undo and redo cover everything.
- **Shape the sounds.** The selected track's knobs are below the tracks.
  **See how it is made** shows the instrument's Faust source: edit it and it
  recompiles as you type, with errors shown under the editor and the last
  version that compiled still playing. There are eight instruments to start
  from: a plucked string, an electric piano, an FM bell, a pad, a bass, a
  flute, a drum kit and a single drum.
- **Download it.** WAV (48 kHz stereo), MP3, or a 1080 by 1920 video of the
  sand plate and spectrum drawn from the song's audio. All three are made in
  the browser from an offline render; nothing is uploaded.
- **Share it.** A short link (`…/s/Ab3dE5fG7h`, the song is stored by the
  server), or a long link that carries the whole song after the `#` and needs
  no server. Either one opens the song ready to play, and **Remix** turns it
  into your own copy. On a phone, **Share** stores the song and opens the
  phone's own share sheet with the short link.

The song you are working on stays in your browser between visits.

The sand is thrown off the plate where it moves and gathers on the lines
that stay still; drag the plate to look at it from elsewhere. The picture
uses WebGPU (400,000 grains of sand, 300,000 on a phone). Current
Chrome or Edge is the surest; Safari 26 has it, and so does Firefox on
Windows and on Macs with Apple silicon. Without WebGPU the page draws the
same sand with WebGL2 and fewer grains (150,000), and without that either, a
flat plate on a 2D canvas. The video download needs WebCodecs.

## Use your own AI assistant

The server is also an [MCP](https://modelcontextprotocol.io) server, so your
own AI assistant can write songs for the studio, as many as you like and
without the daily limit. The address is:

```
https://synth-mcp.tsortanidis.app/mcp
```

It speaks streamable HTTP and asks for no sign-in, so any assistant that
takes a remote MCP server can use it. Where to put the address, from each
one's own documentation in December 2026 (the page's "Use your own AI" sheet
says the same):

- **Claude** (web and desktop): open
  [claude.ai/customize/connectors](https://claude.ai/customize/connectors),
  choose Add, then Add custom connector, paste the address, choose No sign-in
  as the sign-in method, and add it. In a chat, turn it on under the +
  button, then Connectors. The Free plan holds one custom connector.
- **Claude Code:**
  `claude mcp add --transport http synth-studio https://synth-mcp.tsortanidis.app/mcp`
- **ChatGPT** (on the web, in a Business, Enterprise or Edu workspace): open
  [chatgpt.com/plugins](https://chatgpt.com/plugins), select the plus button,
  then Add custom MCP server, paste the address as the Server URL, choose No
  authentication, and select Create as a plugin. In a chat, type `@` and
  pick it.
- **Cursor:** in `~/.cursor/mcp.json`, or `.cursor/mcp.json` in a project:
  `{ "mcpServers": { "synth-studio": { "url": "https://synth-mcp.tsortanidis.app/mcp" } } }`
- **VS Code with Copilot:** from the Command Palette run Chat: Open
  Customizations, select MCP Servers, then Add Server. Choose HTTP, paste the
  address, and name it `synth-studio`.
- **Gemini CLI:**
  `gemini mcp add --transport http synth-studio https://synth-mcp.tsortanidis.app/mcp`.
  In Antigravity CLI, which follows it:
  `agy mcp add --type http synth-studio https://synth-mcp.tsortanidis.app/mcp`
- **Codex CLI:**
  `codex mcp add synth-studio --url https://synth-mcp.tsortanidis.app/mcp`

Then ask for a song, for example "make me a slow lo-fi beat with rain and a
sad piano in Synth studio". The assistant reads the guide, writes the song,
and answers with a link that opens it in the studio, ready to play and remix.

| Tool | What it does |
| --- | --- |
| `get_song_guide` | Returns the song format, how to design an instrument, the bundled instruments and complete example songs (also the resource `synth-studio://guide`) |
| `create_song` | Checks a song, compiles its instruments, stores it and returns a link that opens it in the studio |
| `edit_song` | Applies a small change to a stored song and returns a new link |
| `get_song` | Reads a stored song |
| `compile_instrument` | Compiles one Faust instrument and plays a test note; returns the compiler's errors with their lines |
| `create_instrument` | Stores one instrument with a short demo, as a link |

The song format is in [docs/song-guide.md](docs/song-guide.md), with three
complete songs in [docs/examples](docs/examples).

## Run it locally

### The studio alone

You need [Node.js](https://nodejs.org) 22.18 or later and a current browser.

```sh
npm install
npm run dev
```

Open <http://localhost:5173> (Vite prints another address if that port is
taken). Playing, recording, instruments, downloads and
the long share links all work this way. The page will say that the studio's
server cannot be reached: asking for songs and short links need the server.

### Everything

```sh
npm install
make dev
```

This starts, on your machine and nothing in the cloud: the Firebase emulators
(Firestore on port 8088, Auth on 9099), the Go server on
<http://localhost:8080> (its MCP endpoint is <http://localhost:8080/mcp>) and
the studio on <http://localhost:5173>. Ctrl-C stops all of it. It needs:

- [Go](https://go.dev) 1.26
- the [Firebase CLI](https://firebase.google.com/docs/cli) (`npx` fetches it
  when it is not installed)
- Java, for the emulators

Other ports for the server and the studio: `make dev PORT=8081 VITE_PORT=5174`.

The song maker writes songs with the Claude API. Without a key the page says
that it is not configured and points to "Use your own AI"; everything
else works. To use it locally, set `ANTHROPIC_API_KEY` in your environment
before `make dev`. Do not put the key in a file in this repository.

## How it works

**Songs.** A song is JSON: a tempo, sections and their order, the Faust
source of the song's own instruments, and tracks of notes and knob movements
per section (`src/song/format.ts`, and `server/internal/song` in Go; both are
held to the same test vectors in `test/fixtures/songs.json`).
`src/song/ops.ts` has every edit as a function from one song to the next, and
`src/song/store.ts` keeps the undo history.

**Sound.** `src/audio/compiler.worker.ts` runs the Faust compiler (libfaust,
as WebAssembly) in a Web Worker and compiles a source to a small WebAssembly
module for one voice, plus one for the shared effect. `src/audio/engine.ts`
gives every track its own polyphonic instrument in an AudioWorklet and mixes
them through a limiter; `src/audio/transport.ts` schedules the song's notes a
little ahead of the audio clock. A source that fails to compile never reaches
the audio graph.

**Picture.** An `AnalyserNode` listens to what goes to the speakers.
`src/viz/features.ts` measures it every frame: loudness, pitch, the six
strongest partials, brightness, noisiness and onsets. `src/viz/chladni.ts`
turns each partial into a vibration pattern of a square plate, so pitch and
timbre set the figure and loudness sets how hard the plate shakes.
`src/viz/leap.ts` is the picture. Its grains have a height: where the plate
moves, sand is thrown up and lands a hop nearer the lines that stay still,
and the start of a note lifts the whole figure off the plate. It is drawn
over a dark mirror, a little out of focus away from the middle, with a glow.
It draws through a small kit (`src/viz/kit.ts`) with two backends: WebGPU
(`kit-gpu.ts`, where a compute shader moves the grains) and WebGL2
(`kit-gl.ts`, where transform feedback does), so every shader is written
twice, in WGSL and in GLSL. `src/viz/canvas.ts` is the last resort, on the 2D
canvas.

**Downloads.** `src/export/render.ts` plays the song offline through the same
compiled instruments, faster than real time. The video
(`src/export/video.ts`) runs the same analysis and the same renderer over
that audio, one picture per thirtieth of a second, and hands the pictures to
the browser's encoder: H.264 and AAC in MP4 where the browser can encode
them, VP9 and Opus in WebM otherwise.

**The server.** One Go service (`server/`), made for Cloud Run.

- `POST /api/songs` stores a song under a short random id and
  `GET /api/songs/{id}` reads it. Every song is checked with the same rules
  as in the page, and its instruments are compiled, before it is stored.
- `POST /api/agent` is the song maker: Claude in a loop with three tools.
  Compiler errors and format problems go back to the model until the song is
  valid, within a fixed number of turns and a fixed cost per request.
- A visitor is an anonymous Firebase user, and the song maker is protected by
  Firebase App Check. Each visitor gets 5 songs a day and the song maker as a
  whole stops at USD 10 a day; both numbers are settings. The page shows how
  many songs are left today as it loads (`GET /api/agent`, which only reads;
  a visitor who has never asked for a song is not signed in for it). At
  either limit the prompt box gives way to "Use your own AI assistant", and
  the songs come back the next day. The same way is always one step off: a
  link in the line under the prompt box, and "Use your own AI" among the
  buttons of the top bar (under More on a phone).
- `GET /api/stalled` takes a page's word that it could not start, and
  writes it to the log.
- `/mcp` is the MCP server described above.
- The Faust compiler on the server is the same WebAssembly build the page
  uses, run in Node helper processes, so a song the server accepts compiles
  in the browser.
- Songs, sources and titles have size limits, and every public endpoint has
  an hourly limit per address.
- Data is in Firestore. `firestore.rules` denies every read and write from
  browsers; only the server touches it.

Things to add to the address when trying things out: `?renderer=webgl`
draws with WebGL2 where WebGPU exists, `?renderer=canvas` with the 2D
canvas, and `?grains=1000000` changes the number of grains.

## Tests

```sh
npm test      # the studio's logic, with the real Faust compiler; no network
make test     # that, then the Go tests and the Firestore rules against the emulators
```

`npm test` compiles every bundled instrument and plays notes offline (each
one sounds, stays finite, plays in tune and falls quiet), and covers the song
format and its link encoding, the edits and undo, the offline render and the
WAV file, the piano keys under a finger that slides across them, and where
the picture's numbers sit for both kinds of shader. `make test` adds the
server: the song format in Go against the
shared vectors, the compiler, the MCP tools, the song maker's loop against a
scripted model, the allowance and spend accounting under concurrent requests,
and the Firestore rules. It needs what `make dev` needs, and the two cannot
run at the same time (they use the same emulator ports). The tests never call
the Claude API.

The video needs a browser's encoder, so it is checked in one: with
`npm run dev` running, <http://localhost:5173/dev/export.html> makes each
kind of download from an example song and reports how long each stage took.

`npm run build` type-checks and writes the static site to `dist/`.

## Deploying

[docs/deploy.md](docs/deploy.md) is the record of how the live site was
deployed: the studio as static files on Cloudflare, the server on Google
Cloud Run with Firestore, Firebase anonymous sign-in and App Check, and the
Claude API key in Secret Manager. It names the author's own project and
domains; to run your own copy you need your own. The document lists the
server's settings and the variables the studio is built with.

## Visits

The live site loads the site owner's [Umami](https://umami.is) tracker: no
cookies, and it counts only on `synth-studio.tsortanidis.app`. It records
visits and a few actions (song made, song recorded, download by format, share
link created, shared song opened, remix). What a song holds is never sent.

A page that cannot start says so instead of waiting without a word: when its
code does not arrive, or the compiler or the song's instruments take too
long, it names the step and offers Try again, which fetches fresh copies. It
also tells the studio's server which step stalled (the step, the reason, and
the file name of the page's script; nothing about the visitor or the song),
so that a failure on a phone nobody can plug in can still be found.

A copy you build yourself has no tracker: the tag is added only when the
build is given one (`UMAMI_SRC` and `UMAMI_ID`, see
[docs/deploy.md](docs/deploy.md)).

## Licence

Synth studio is under the [MIT licence](LICENSE).

It is built on the [Faust](https://faust.grame.fr) compiler and libraries
(GRAME), [CodeMirror](https://codemirror.net),
[Mediabunny](https://mediabunny.dev), the [LAME](https://lame.sourceforge.io)
MP3 encoder, the Firebase SDKs, the MCP and Anthropic Go SDKs, and the
typefaces Anybody and Commit Mono.
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) has each one's licence and
copyright, and what those licences ask of someone who serves a copy of the
site. The build puts that file and the licence texts into the site itself,
under `/licenses/`, and the page links to them as "Open-source notices".
