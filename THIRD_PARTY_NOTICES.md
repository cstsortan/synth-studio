# Third-party notices

Synth studio's own code, instruments, example songs and documents are under
the MIT licence in [LICENSE](LICENSE). This file lists the work of others
that it is built on: what goes to a visitor's browser, what runs in the
server, and what is only used to build and test.

No third-party code is stored in this repository. It arrives with
`npm install` and `go mod download`, and reaches people in two built things:
the studio (`npm run build`, the `dist` folder) and the server (the
`Dockerfile`'s image).

Every licence and copyright line below was read from the files of the
versions pinned in `package-lock.json` and `go.sum` in December 2026: the
`license` field and licence file of each npm package under `node_modules`,
the licence file of each Go module in the module cache, and the licence
declarations inside the Faust libraries. Where a statement comes from
somewhere else, it says so. This is the author's reading of those licences,
not legal advice.

## In the studio (goes to the browser)

| What | Version | Licence | Copyright | How it ships |
| --- | --- | --- | --- | --- |
| [Faust compiler](https://github.com/grame-cncm/faust) (libfaust, built to WebAssembly) | 2.95.5 | LGPL-2.1-or-later | "Copyright (C) 2003-2024 GRAME, Centre National de Creation Musicale", "Copyright (C) 2023-2024 INRIA" (upstream `COPYING.txt` at the 2.95.5 tag; the npm package has no separate statement for the compiler) | As its own files, unchanged: `libfaust-wasm.wasm` and `libfaust-wasm.data` |
| [faustwasm](https://github.com/grame-cncm/faustwasm) (`@grame/faustwasm`) | 0.25.1 | `"license": "LGPL-2.1"`; its `COPYING.txt` says "either version 2.1 of the License, or (at your option) any later version" | "FAUST wasm, Copyright (C) 2021-2026 GRAME, Centre National de Creation Musicale" | `dist/esm/index.js` is bundled into the page's scripts and the compiler's worker; `dist/worklet/faust-processor.js` ships as its own file. Both unchanged |
| [Faust libraries](https://github.com/grame-cncm/faustlibraries) | inside `libfaust-wasm.data` | Per library and per function, see below | See below | As text inside `libfaust-wasm.data`, unchanged. The compiler reads them when an instrument says `import("stdfaust.lib")` |
| [CodeMirror 6](https://codemirror.net): `codemirror` 6.0.2, `@codemirror/state` 6.7.6, `view` 6.44.4, `language` 6.13.1, `commands` 6.11.2, `search` 6.7.3, `autocomplete` 6.20.4, `lint` 6.9.8, `streamparser` 6.0.0 | as listed | MIT | "Copyright (C) 2018-2021 by Marijn Haverbeke <marijn@haverbeke.berlin> and others" | Bundled into the page's scripts |
| [Lezer](https://lezer.codemirror.net): `@lezer/common` 1.5.7, `@lezer/highlight` 1.2.5, `@lezer/lr` 1.4.14 | as listed | MIT | "Copyright (C) 2018 by Marijn Haverbeke <marijn@haverbeke.berlin> and others" | Bundled |
| `style-mod` 4.1.5, `w3c-keyname` 2.2.8, `crelt` 1.0.7, `@marijn/find-cluster-break` 1.0.4 (used by CodeMirror) | as listed | MIT | Marijn Haverbeke and others, 2016 to 2024 (each package's `LICENSE`) | Bundled |
| [Mediabunny](https://mediabunny.dev) | 1.66.8 | MPL-2.0 | "Copyright (c) 2026-present, Vanilagy and contributors" (source file headers) | Bundled into the page's scripts; its source is not modified |
| [wasm-media-encoders](https://github.com/arseneyr/wasm-media-encoders) | 0.7.0 | MIT | "Copyright (c) 2020-2024 arseneyr" | Its JavaScript is bundled into the page's scripts |
| [LAME](https://lame.sourceforge.io) MP3 encoder, inside wasm-media-encoders' `wasm/mp3.wasm` | 3.100 (the package builds it from <https://github.com/arseneyr/lame>, "Git mirror of LAME release 3.100") | LGPL: its source files say "GNU Library General Public License ... either version 2 of the License, or (at your option) any later version", and its `LICENSE` says "Can I use LAME in my commercial program? Yes, you can, under the restrictions of the LGPL (see COPYING in this folder)." Both read from the mirror named on the left; the npm package does not include LAME's licence | The LAME project, <https://lame.sourceforge.io> | As its own file, unchanged: `mp3.wasm`. The package's Ogg Vorbis encoder (`ogg.wasm`) is not used and not shipped |
| [Firebase JavaScript SDK](https://github.com/firebase/firebase-js-sdk): `firebase` 13.5.1, of which `@firebase/app` 0.16.8, `auth` 1.13.13, `app-check` 0.14.0, `util` 1.15.4, `component` 0.7.6, `logger` 0.5.2 | as listed | Apache-2.0 | "Copyright 2019 Google LLC" and later years (source file headers). The packages have no `NOTICE` file | Bundled into scripts the page loads when it needs them |
| `idb` (used by Firebase) | 7.1.1 | ISC | "Copyright (c) 2016, Jake Archibald <jaffathecake@gmail.com>" | Bundled |
| `tslib` (used by Firebase and by faustwasm's build) | 2.9.1 | 0BSD | "Copyright (c) Microsoft Corporation." | Bundled |
| `@swc/helpers` (used by wasm-media-encoders) | 0.5.24 | Apache-2.0 | See its `LICENSE` | Bundled where the encoder's code uses it |
| [Anybody](https://github.com/Etcetera-Type-Co/Anybody) typeface (`@fontsource-variable/anybody`) | 5.3.1 | OFL-1.1 | "Copyright 2020 The Anybody Project Authors (https://github.com/Etcetera-Type-Co/Anybody)" | Font files (`.woff2`), unchanged |
| [Commit Mono](https://commitmono.com) typeface (`@fontsource/commit-mono`) | 5.3.1 | OFL-1.1 | Eigil Nikolajsen (the package's `metadata.json`: `"attribution": "Eigil Nikolajsen"`; its `LICENSE` has the licence text without a copyright line) | Font files (`.woff2`, `.woff`), unchanged |

faustwasm's own build contains code from other packages: `@aws-crypto/sha256-js`
and `@aws-crypto/util` (Apache-2.0), `tslib` (0BSD), and parts of the Web
Audio Modules SDK (`@webaudiomodules/sdk-parammgr`, MIT). Those four licences
are from the packages' npm metadata, not from files in this checkout.

### The Faust libraries the bundled instruments use

The nine sources in `src/instruments/*.dsp` and `src/ui/template.dsp` import
`stdfaust.lib` and call functions of `basics`, `delays`, `envelopes`,
`filters`, `maths`, `noises`, `oscillators`, `reverbs`, `routes` and
`signals` (and `platform`, which the others include). The compiler writes the
licence of every library function an instrument uses into the compiled
instrument's metadata. This is all of it, for all nine:

| Library | Version | What the metadata and the library's header say |
| --- | --- | --- |
| `maths.lib` | 2.9.6 | `LicenseRef-LGPL-2.1-or-later-with-Faust-exception`, copyright GRAME |
| `envelopes.lib` | 1.3.5 | `LicenseRef-LGPL-2.1-or-later-with-Faust-exception`, copyright GRAME; `adsre`, `are`, `asrfe`: `LicenseRef-STK-4.3`, Julius O. Smith III |
| `filters.lib` | 1.13.7 | `LicenseRef-STK-4.3` for `lowpass`, `highpass`, `resonlp`, `resonbp`, `dcblocker`, `dcblockerat`, `pole`, `zero`, `allpass_comb`, `tf1s`, `tf2s`, `lowpass0_highpass1`: "Copyright (C) 2003-2019 by Julius O. Smith III <jos@ccrma.stanford.edu>"; `svf`: `LicenseRef-STK-4.3`, "Copyright (C) 2020 Oleg Nesterov <oleg@redhat.com>"; `_tanhalf`: MIT, Julius O. Smith III |
| `oscillators.lib` | 1.9.6 | `LicenseRef-STK-4.3` for `saw2ptr`, `sawN` (Julius O. Smith III) and `lf_sawpos` (Bart Brouns, revised by Stéphane Letz); `hs_oscsin`, `hs_phasor`: Mike Olsen, no licence of their own declared |
| `reverbs.lib` | 1.6.2 | `zita_rev1_stereo` is in the library's "jos section": "Copyright (C) 2003-2017 by Julius O. Smith III <jos@ccrma.stanford.edu> ... released under the (MIT-style) STK-4.3 license" |
| `delays.lib` | 1.3.4 | `fdelay4`, `fdelayltv`: Julius O. Smith III; no licence of their own declared |
| `routes.lib` | 1.4.1 | `hadamard`: Remy Muller, revised by Romain Michon; no licence of its own declared |
| `basics.lib`, `noises.lib`, `signals.lib`, `platform.lib` | 1.23.10, 1.9.3, 1.8.3, 1.3.2 | No licence declared for the functions used |

Where a function declares none, its library's section header applies. The
libraries have two such headers: the "GRAME section" (LGPL 2.1 or later with
the exception quoted below) and the "jos section" (STK-4.3).

The GRAME exception, from the libraries' own text: "As a special exception,
you may create a larger FAUST program which directly or indirectly imports
this library file and still distribute the compiled code generated by the
FAUST compiler, or a modified version of this compiled code, under your own
copyright and license. This EXCEPTION TO THE LGPL LICENSE explicitly grants
you the right to freely choose the license for the resulting compiled code."

The same data file holds the whole Faust library set, and some of its
functions declare licences that have no such exception:

- GPL-3.0-only: the compressors, expanders and limiters of
  `compressors.lib`; `parallelOp`, `parallelMin`, `parallelMax`,
  `parallelMean` and `parallelRMS` in `basics.lib`; the reverbs `vital_rev`
  and `kb_rom_rev1` (and their demos in `demos.lib`).
- AGPL-3.0-only: `processArray` and `tabulateNd` in `basics.lib`.
- GPL-2.0-or-later: `jprev_demo` and `greyhole_demo` in `demos.lib`.
- LGPL-2.1-only: the `ja_` functions of `hysteresis.lib`. LGPL-3.0-only:
  `frdtable` and `frwtable` in `interpolators.lib`.

No bundled instrument calls one of these, and `npm test` fails if one starts
to use a GPL or AGPL function. An instrument that a visitor, the song maker or a
connected Claude writes may call one; that licence then applies to the
compiled instrument. A song always carries the full Faust source of its own
instruments. Neither the studio nor the server checks the licences of the
functions such an instrument calls.

## Loaded while the page runs, from other servers (not part of the build)

- The [Umami](https://umami.is) tracker script, from the site owner's own
  Umami server, named in `index.html`.
- Google's reCAPTCHA Enterprise script, which Firebase App Check loads when a
  song is asked for. Google's terms apply to it; it has no open licence.

## In the server

The server is a Go program (`server/`) and a Node helper that runs the same
`@grame/faustwasm` package as above (LGPL-2.1-or-later), unchanged, from
`node_modules` in the image.

Go modules linked into the binary (`go list -deps ./server`), 67 in all:

| Module | Version | Licence | Copyright |
| --- | --- | --- | --- |
| [github.com/modelcontextprotocol/go-sdk](https://github.com/modelcontextprotocol/go-sdk) | 1.9.1 | Apache-2.0 for new code, MIT for contributions not yet relicensed (its `LICENSE` holds both texts) | "Copyright (c) 2024-2025 Model Context Protocol a Series of LF Projects, LLC." |
| [github.com/anthropics/anthropic-sdk-go/v2](https://github.com/anthropics/anthropic-sdk-go) | 2.27.0 | Apache-2.0 (`LICENSE`); MIT for what was published before v2.0.0 (`LICENSE-MIT`) | "Copyright 2023 Anthropic, PBC." |
| [firebase.google.com/go/v4](https://github.com/firebase/firebase-admin-go) | 4.23.0 | Apache-2.0 | Google |
| [cloud.google.com/go/firestore](https://pkg.go.dev/cloud.google.com/go/firestore) | 1.30.0 | Apache-2.0 | Google |
| [google.golang.org/grpc](https://github.com/grpc/grpc-go) | 1.86.0 | Apache-2.0, with a `NOTICE.txt`: "Copyright 2014 gRPC authors." | gRPC authors |

Those five are the ones `go.mod` asks for. The other 62 come with them:

- **Apache-2.0** (36): `cel.dev/expr`; `cloud.google.com/go` and its `auth`,
  `auth/oauth2adapt`, `compute/metadata`, `iam`, `longrunning`, `monitoring`
  and `storage` modules; `github.com/cncf/xds/go`;
  `github.com/envoyproxy/go-control-plane/envoy`;
  `github.com/envoyproxy/protoc-gen-validate`; `github.com/go-jose/go-jose/v4`;
  `github.com/go-logr/logr` and `stdr`; `github.com/google/s2a-go`;
  `github.com/googleapis/enterprise-certificate-proxy`;
  `github.com/GoogleCloudPlatform/opentelemetry-operations-go` (two modules);
  `github.com/MicahParks/keyfunc` ("Copyright 2021 Micah Parks");
  `github.com/pb33f/ordered-map/v2`; `github.com/spiffe/go-spiffe/v2`;
  `go.opentelemetry.io/auto/sdk`, `go.opentelemetry.io/contrib` (three
  modules) and `go.opentelemetry.io/otel` (six modules);
  `go.yaml.in/yaml/v4` (with a `NOTICE`: "Copyright 2011-2016 Canonical
  Ltd."; parts are MIT, "Copyright (c) 2006-2010 Kirill Simonov");
  `google.golang.org/genproto` (three modules).
- **BSD-3-Clause** (13): `golang.org/x/crypto`, `net`, `oauth2`, `sync`,
  `sys`, `text`, `time` ("Copyright 2009 The Go Authors.");
  `google.golang.org/protobuf` ("Copyright (c) 2018 The Go Authors.");
  `google.golang.org/api` ("Copyright (c) 2011 Google Inc.");
  `github.com/googleapis/gax-go/v2` ("Copyright 2016, Google Inc.");
  `github.com/google/uuid` ("Copyright (c) 2009,2014 Google Inc.");
  `github.com/bahlo/generic-list-go` ("Copyright (c) 2009 The Go Authors.");
  `github.com/yosida95/uritemplate/v3` ("Copyright (C) 2016, Kohei YOSHIDA").
- **MIT** (13): `github.com/buger/jsonparser` (Leonid Bugaev);
  `github.com/cespare/xxhash/v2` (Caleb Spare); `github.com/felixge/httpsnoop`
  (Felix Geisendörfer); `github.com/golang-jwt/jwt/v4` (Dave Grijalva);
  `github.com/google/jsonschema-go` (JSON Schema Go Project Authors);
  `github.com/invopop/jsonschema` (Alec Thomas); `github.com/segmentio/asm`
  and `encoding` (Segment); `github.com/standard-webhooks/standard-webhooks`
  (Svix); `github.com/tidwall/gjson`, `match`, `pretty`, `sjson` (Josh Baker).

The Go standard library is in the binary too (BSD-3-Clause, "Copyright 2009
The Go Authors."). The image is built on `node:22-alpine`: Node.js and Alpine
Linux packages, each under its own licence. Exact versions of
every module are in `go.sum`; each module's licence file is in its folder
under `$(go env GOMODCACHE)`.

## Only for building and testing (not shipped)

[Vite](https://vite.dev) 8 (MIT), [TypeScript](https://www.typescriptlang.org)
7 (Apache-2.0), `@firebase/rules-unit-testing` (Apache-2.0), type declaration
packages (`@types/*`, `@webgpu/types`), the Firebase CLI and its emulators,
and Wrangler.

## Where the full licence texts are

With the built site, under `/licenses/` (see the end of this file). Elsewhere:

| Licence | Text |
| --- | --- |
| LGPL-2.1 | <https://www.gnu.org/licenses/old-licenses/lgpl-2.1.txt>; after `npm install`, `node_modules/@grame/faustwasm/COPYING.txt` |
| GNU Library GPL 2.0 (LAME) | <https://www.gnu.org/licenses/old-licenses/lgpl-2.0.txt>; LAME's own note is at <https://lame.sourceforge.io/license.txt> |
| MPL-2.0 | <https://www.mozilla.org/MPL/2.0/>; `node_modules/mediabunny/LICENSE` |
| Apache-2.0 | <https://www.apache.org/licenses/LICENSE-2.0.txt>; `node_modules/typescript/LICENSE` among others |
| OFL-1.1 | <https://openfontlicense.org/open-font-license-official-text/>; `node_modules/@fontsource-variable/anybody/LICENSE`, `node_modules/@fontsource/commit-mono/LICENSE` |
| MIT, ISC, 0BSD, BSD-3-Clause | The `LICENSE` file of each package under `node_modules`, and of each Go module under the module cache |
| STK-4.3 | <https://github.com/thestk/stk/blob/master/LICENSE>; quoted in the Faust libraries' documentation at <https://faustlibraries.grame.fr> |

## What these licences ask, and where that stands

**This repository.** It holds no third-party code, so publishing it under MIT
puts no further duty on it. MIT is compatible with using LGPL, MPL and
Apache libraries the way listed above.

**Compiled instruments.** From the [Faust
FAQ](https://faustdoc.grame.fr/manual/faq/): "The LGPL license of the compiler
doesn't apply to the code generated by the compiler" and "The license of the
code generated by the Faust compiler depends only on the licenses of the
input files." The input files are the instruments here (MIT) and the library
functions they call (STK-4.3, MIT, and LGPL with the exception above), so the
bundled instruments, compiled, stay MIT.

**The built site.** A copy of `dist` hands out other people's work, and four
of the licences ask something of whoever serves it:

1. *LGPL (libfaust, faustwasm, LAME)*: say prominently that the library is
   used and that it is under the LGPL, supply a copy of the LGPL, and make
   the library's source available along with what someone needs to swap in a
   changed library. The libraries are used unchanged, so their source is the
   upstream releases: Faust [2.95.5](https://github.com/grame-cncm/faust/releases/tag/2.95.5),
   faustwasm 0.25.1 on [npm](https://www.npmjs.com/package/@grame/faustwasm/v/0.25.1),
   LAME 3.100 as mirrored at <https://github.com/arseneyr/lame>. libfaust and
   LAME ship as separate `.wasm` files that can be replaced; faustwasm's
   JavaScript is bundled, and this repository, once public, is what lets
   someone rebuild the site around a changed copy.
2. *MPL-2.0 (Mediabunny)*: tell recipients where the source is. It is used
   unchanged: <https://github.com/Vanilagy/mediabunny>, version 1.66.8.
3. *MIT, ISC, BSD, Apache-2.0 (CodeMirror, Lezer, Firebase and the rest)*:
   keep the copyright and permission notices with copies of the software.
   Apache-2.0 also asks for a copy of the licence.
4. *OFL-1.1 (the two typefaces)*: keep the copyright notice and the licence
   with the font files, as text files or inside the fonts' own metadata.

**How the site meets them.** The build copies this file and the licence
texts into the site's `licenses` folder (the list is in `vite.config.ts`):
`notices.txt` is this file, and beside it are `LGPL-2.1.txt`,
`MPL-2.0.txt`, `Apache-2.0.txt`, the two typefaces' `OFL-1.1` files with
their copyright lines, the MIT texts of CodeMirror and wasm-media-encoders,
and Synth studio's own MIT licence. The page links to it as "Open-source
notices", next to the line that says "Faust 2.95.5 in WebAssembly" (on a
phone, at the top of the sand plate). The built scripts themselves carry no
notices, which is why the served folder exists. Whether the fonts' own
metadata still carries their notices after Fontsource's subsetting was not
checked; the served files cover it either way.

**The server image.** It is built and run privately and not handed to anyone,
so nothing is asked yet. Whoever publishes the image should put this file and
the licence texts in it.
