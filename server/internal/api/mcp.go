package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"strings"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"synthstudio/server/internal/faust"
	"synthstudio/server/internal/song"
	"synthstudio/server/internal/store"
	"synthstudio/server/internal/studio"
)

// What a Claude that connects to this server is told about it.
const mcpInstructions = `Synth studio is a website where people make music with instruments written in Faust and watch the sound move sand on a plate. With these tools you compose for it: you write a whole song as one JSON object (tempo, key, form, several tracks of notes, automation, and instruments you design for it), and get back a link that opens the song in the studio, ready to play, edit and share.

Read the guide first: call get_song_guide once before writing anything. It is the complete format, the bundled instruments with their controls, how to design an instrument, and how to make it sound like music.

Then call create_song with the song. Every song is checked against the guide and each of its own instruments is compiled with the real Faust compiler and test-played; if anything is wrong you get every problem back, exactly located: fix them and call again. To change a song later ("make the drums busier", "add a bassline"), call edit_song with its id and only what changes; it returns a new link, and the old one keeps working.

Designing instruments is encouraged: use the bundled ones for parts that only need to work, and write the song's own Faust instruments wherever a fresh sound would give it character, always when the person asks for a particular sound. compile_instrument tries one out without saving anything; create_instrument saves a single instrument with a short demo so it can be played from the studio's keyboard.

Always give the person the link.`

type (
	noInput   struct{}
	songInput struct {
		Song json.RawMessage `json:"song"`
	}
	editInput struct {
		ID   string          `json:"id"`
		Edit json.RawMessage `json:"edit"`
	}
	idInput struct {
		ID string `json:"id"`
	}
	sourceInput struct {
		Source string `json:"source"`
	}
	instrumentInput struct {
		Source string          `json:"source"`
		Name   string          `json:"name"`
		Demo   json.RawMessage `json:"demo"`
	}
)

func schema(s string) json.RawMessage { return json.RawMessage(s) }

// mcp is the MCP server, over streamable HTTP. It keeps no sessions: every
// request stands alone, so any instance can answer any request and the
// service can scale to zero between them.
func (s *Server) mcp() http.Handler {
	server := mcp.NewServer(&mcp.Implementation{Name: "Synth studio", Title: "Synth studio", Version: "1.0.0"}, &mcp.ServerOptions{Instructions: mcpInstructions})

	readOnly := &mcp.ToolAnnotations{ReadOnlyHint: true, IdempotentHint: true, OpenWorldHint: ptr(false)}
	creates := &mcp.ToolAnnotations{DestructiveHint: ptr(false), OpenWorldHint: ptr(false)}

	mcp.AddTool(server, &mcp.Tool{
		Name:        "get_song_guide",
		Title:       "Read the song guide",
		Description: "The complete guide to writing songs for Synth studio: the song format and its limits, how to change a song, how to design a Faust instrument, the bundled instruments with their controls, example songs and example instruments. Read it once before the first create_song or create_instrument; everything you send is checked against it.",
		InputSchema: schema(`{"type":"object","properties":{}}`),
		Annotations: readOnly,
	}, func(context.Context, *mcp.CallToolRequest, noInput) (*mcp.CallToolResult, any, error) {
		return say(studio.Guide()), nil, nil
	})

	mcp.AddTool(server, &mcp.Tool{
		Name:        "create_song",
		Title:       "Create a song",
		Description: "Save a song and get the link that opens it in Synth studio, ready to play. This is the main tool: write the whole song (tempo, key, sections, form, tracks with notes, and any instruments you design for it under `instruments`) as described in the guide from get_song_guide, which you should read first. Designing the song's own Faust instruments is encouraged wherever a fresh sound would make the music better. The song is checked and its instruments are compiled and test-played; on failure every problem is listed with its place (track, note, line of the instrument): fix them all and call again. Give the person the link.",
		InputSchema: schema(`{"type":"object","properties":{"song":{"type":"object","description":"The complete song in the format of the guide: v, title, bpm, key, sections, form, instruments, tracks."}},"required":["song"]}`),
		Annotations: creates,
	}, func(ctx context.Context, req *mcp.CallToolRequest, in songInput) (*mcp.CallToolResult, any, error) {
		if refusal := s.mcpLimit(req, "mcp_create"); refusal != nil {
			return refusal, nil, nil
		}
		id, checked, problems, err := s.save(ctx, in.Song, "song", "mcp", "")
		return s.saved("The song was not saved.", "create_song", id, checked, problems, err), nil, nil
	})

	mcp.AddTool(server, &mcp.Tool{
		Name:        "edit_song",
		Title:       "Change a song",
		Description: "Change a saved song by sending only what changes, and get a new link (the old one keeps working). `edit` may hold any of: title, bpm, key, form, sections (the whole new list), instruments (each replaces the instrument with that id or is added; every track using the id gets the new sound), tracks (each replaces the track with the same name, whole, or is added) and remove_tracks. Tracks and instruments you do not mention stay as they are: do not send them again. See \"Changing a song\" in the guide. Checked like create_song; on failure fix every problem listed and call again.",
		InputSchema: schema(`{"type":"object","properties":{"id":{"type":"string","description":"The id of the song to change: the last part of its link."},"edit":{"type":"object","description":"Only what changes: any of title, bpm, key, form, sections, instruments, tracks, remove_tracks."}},"required":["id","edit"]}`),
		Annotations: creates,
	}, func(ctx context.Context, req *mcp.CallToolRequest, in editInput) (*mcp.CallToolResult, any, error) {
		if refusal := s.mcpLimit(req, "mcp_create"); refusal != nil {
			return refusal, nil, nil
		}
		parent, current, refusal := s.mcpSong(ctx, in.ID)
		if refusal != nil {
			return refusal, nil, nil
		}
		checked, problems, err := studio.Edit(ctx, s.Compiler, current, in.Edit)
		var id string
		if err == nil && problems == nil {
			id, err = s.store(ctx, checked, parent.Kind, "mcp", parent.ID)
		}
		return s.saved("The song was not changed.", "edit_song", id, checked, problems, err), nil, nil
	})

	mcp.AddTool(server, &mcp.Tool{
		Name:        "get_song",
		Title:       "Read a song",
		Description: "The JSON of a saved song, by its id (the last part of its link). Use it to look at a song before changing it with edit_song, or to continue a song from an earlier conversation.",
		InputSchema: schema(`{"type":"object","properties":{"id":{"type":"string","description":"The id of the song: the last part of its link."}},"required":["id"]}`),
		Annotations: readOnly,
	}, func(ctx context.Context, _ *mcp.CallToolRequest, in idInput) (*mcp.CallToolResult, any, error) {
		stored, _, refusal := s.mcpSong(ctx, in.ID)
		if refusal != nil {
			return refusal, nil, nil
		}
		body := map[string]any{"id": stored.ID, "url": s.link(stored.ID), "kind": stored.Kind, "by": stored.By, "song": json.RawMessage(stored.JSON)}
		if stored.Parent != "" {
			body["parent"] = stored.Parent
		}
		raw, _ := json.Marshal(body)
		return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: string(raw)}}, StructuredContent: json.RawMessage(raw)}, nil, nil
	})

	mcp.AddTool(server, &mcp.Tool{
		Name:        "compile_instrument",
		Title:       "Try out an instrument",
		Description: "Compile one Faust instrument with the real Faust compiler and play a test note, without saving anything. Returns its name, its controls (the names a song uses in `params` and `ctl`, with their ranges) and the level of the test note; or the compiler's error with its line; or what is wrong with the sound (silent, too loud, never falls silent). A helper for getting an instrument right before putting it in a song: create_song and edit_song run the same check on a song's instruments. The source must follow \"Designing an instrument\" in the guide.",
		InputSchema: schema(`{"type":"object","properties":{"source":{"type":"string","description":"The complete Faust source of the instrument."}},"required":["source"]}`),
		Annotations: readOnly,
	}, func(ctx context.Context, req *mcp.CallToolRequest, in sourceInput) (*mcp.CallToolResult, any, error) {
		if refusal := s.mcpLimit(req, "compile"); refusal != nil {
			return refusal, nil, nil
		}
		r, err := s.Compiler.Compile(ctx, in.Source)
		if err != nil {
			return s.mcpUnavailable(err), nil, nil
		}
		if !r.OK {
			return problem("The instrument does not work yet. Fix this and call compile_instrument again:", r.Problem()), nil, nil
		}
		return &mcp.CallToolResult{
			Content:           []mcp.Content{&mcp.TextContent{Text: describeInstrument(r)}},
			StructuredContent: map[string]any{"name": r.Name, "controls": r.Controls, "peak": r.Peak, "warnings": append([]string{}, r.Warnings...)},
		}, nil, nil
	})

	mcp.AddTool(server, &mcp.Tool{
		Name:        "create_instrument",
		Title:       "Save an instrument",
		Description: "Save one Faust instrument on its own and get a link that opens Synth studio with it ready to play from the keyboard, with its knobs. Use it when the person wants a sound rather than a song (\"make me a glassy underwater lead\"). It is compiled and test-played first; on failure fix what is reported and call again. For an instrument that belongs to a song, put it in the song's `instruments` and use create_song instead.",
		InputSchema: schema(`{"type":"object","properties":{"source":{"type":"string","description":"The complete Faust source of the instrument, as under \"Designing an instrument\" in the guide."},"name":{"type":"string","description":"What to call it. Left out: the name the source declares."},"demo":{"type":"array","description":"Notes that show the instrument off, played when the link opens: [start, pitch, length, velocity] each, within 16 beats at 96 bpm. Left out: a short arpeggio and a chord.","items":{"type":"array","items":{"type":"number"}}}},"required":["source"]}`),
		Annotations: creates,
	}, func(ctx context.Context, req *mcp.CallToolRequest, in instrumentInput) (*mcp.CallToolResult, any, error) {
		if refusal := s.mcpLimit(req, "mcp_create"); refusal != nil {
			return refusal, nil, nil
		}
		// Compiled here first for the name it declares; the check below finds the result remembered.
		r, err := s.Compiler.Compile(ctx, in.Source)
		if err != nil {
			return s.mcpUnavailable(err), nil, nil
		}
		if !r.OK {
			return problem("The instrument was not saved. Fix this and call create_instrument again:", r.Problem()), nil, nil
		}
		name := in.Name
		if strings.TrimSpace(name) == "" {
			name = r.Name
		}
		id, checked, problems, err := s.save(ctx, studio.InstrumentSong(name, in.Source, in.Demo), "instrument", "mcp", "")
		result := s.saved("The instrument was not saved.", "create_instrument", id, checked, problems, err)
		if !result.IsError {
			result.Content = append(result.Content, &mcp.TextContent{Text: describeInstrument(r)})
		}
		return result, nil, nil
	})

	server.AddResource(&mcp.Resource{
		URI:         "synth-studio://guide",
		Name:        "song-guide",
		Title:       "Synth studio song guide",
		Description: "The complete guide to writing songs and instruments for Synth studio. The same text as the get_song_guide tool.",
		MIMEType:    "text/markdown",
	}, func(_ context.Context, req *mcp.ReadResourceRequest) (*mcp.ReadResourceResult, error) {
		return &mcp.ReadResourceResult{Contents: []*mcp.ResourceContents{{URI: req.Params.URI, MIMEType: "text/markdown", Text: studio.Guide()}}}, nil
	})

	return mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server { return server }, &mcp.StreamableHTTPOptions{
		Stateless:    true,
		JSONResponse: true, // one JSON answer for one request: nothing here streams
		// The request body was already read and held to its size limit, see limited.
	})
}

func ptr[T any](v T) *T { return &v }

func say(text string) *mcp.CallToolResult {
	return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: text}}}
}

// problem is a tool result that says what to fix. It is marked as an error
// so that the model reads it as one and tries again.
func problem(headline string, problems ...string) *mcp.CallToolResult {
	var b strings.Builder
	b.WriteString(headline)
	for _, p := range problems {
		b.WriteString("\n- " + p)
	}
	result := say(b.String())
	result.IsError = true
	return result
}

// mcpLimit holds an address to its hourly number of calls of a kind. It
// returns nil when the call may go on.
func (s *Server) mcpLimit(req *mcp.CallToolRequest, kind string) *mcp.CallToolResult {
	address := ""
	if req != nil && req.Extra != nil {
		address = req.Extra.Header.Get(addressHeader)
	}
	if ok, wait := s.limits.allow(kind, address); !ok {
		s.Log.Warn("rate limited", "kind", kind, "address", address)
		return problem("Too many of these calls from this address in the last hour. Try again in " + human(wait) + ".")
	}
	return nil
}

func (s *Server) mcpUnavailable(err error) *mcp.CallToolResult {
	if errors.Is(err, faust.ErrBusy) {
		return problem("The instrument compiler is busy. Call the tool again in a moment with the same input.")
	}
	s.Log.Error("mcp tool", "err", err)
	return problem("That did not work on the server's side. Call the tool again in a moment with the same input.")
}

// mcpSong loads a stored song for a tool.
func (s *Server) mcpSong(ctx context.Context, id string) (*store.Song, *song.Song, *mcp.CallToolResult) {
	// A whole link is as good as its last part
	id = strings.TrimSpace(id)
	if at := strings.LastIndex(id, "/"); at >= 0 {
		id = id[at+1:]
	}
	stored, err := s.Store.Song(ctx, id)
	if errors.Is(err, store.ErrNotFound) {
		return nil, nil, problem(fmt.Sprintf("There is no song with the id %q. The id is the last part of a song's link.", id))
	}
	if err != nil {
		return nil, nil, s.mcpUnavailable(err)
	}
	current, problems := song.Parse(stored.JSON, studio.Catalog())
	if problems != nil {
		s.Log.Error("a stored song no longer passes the check", "id", id, "problems", []string(problems))
		return nil, nil, problem("This song was saved by an older version of the studio and cannot be changed. Write it again with create_song.")
	}
	return stored, current, nil
}

// saved is the answer of a tool that stores a song.
func (s *Server) saved(headline, tool, id string, checked *studio.Checked, problems []string, err error) *mcp.CallToolResult {
	if err != nil {
		return s.mcpUnavailable(err)
	}
	if problems != nil {
		return problem(headline+" Fix every one of these and call "+tool+" again:", problems...)
	}
	seconds := math.Round(checked.Song.Seconds())
	text := fmt.Sprintf("Saved. Link: %s\nId: %s\nLength: %.0f seconds\n%s", s.link(id), id, seconds, checked.Song.Summary())
	if len(checked.Warnings) > 0 {
		text += "\nWorth fixing with edit_song:\n- " + strings.Join(checked.Warnings, "\n- ")
	}
	return &mcp.CallToolResult{
		Content:           []mcp.Content{&mcp.TextContent{Text: text}},
		StructuredContent: map[string]any{"id": id, "url": s.link(id), "seconds": seconds, "summary": checked.Song.Summary(), "warnings": append([]string{}, checked.Warnings...)},
	}
}

func describeInstrument(r *faust.Result) string {
	var b strings.Builder
	name := r.Name
	if name == "" {
		name = "The instrument"
	}
	fmt.Fprintf(&b, "%s compiles and plays. One test note peaks at %g.\n", name, r.Peak)
	if len(r.Controls) == 0 {
		b.WriteString("It has no controls of its own.")
	} else {
		b.WriteString("Controls, as a song names them in params and ctl:")
		for _, c := range r.Controls {
			unit := ""
			if c.Unit != "" {
				unit = " " + c.Unit
			}
			fmt.Fprintf(&b, "\n- %s: %g to %g, default %g%s", c.Key, c.Min, c.Max, c.Init, unit)
		}
	}
	for _, w := range r.Warnings {
		b.WriteString("\nWarning: " + w)
	}
	return b.String()
}
