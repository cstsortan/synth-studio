// Package synthstudio holds the files the Go server shares with the studio:
// the song guide, the example songs and the bundled instruments. They are
// compiled into the server, so the browser and the server can never disagree
// about what an instrument is called or which controls it has.
package synthstudio

import "embed"

//go:embed docs/song-guide.md docs/examples/*.json src/instruments/*.dsp src/instruments/list.json src/instruments/controls.json
var Assets embed.FS
