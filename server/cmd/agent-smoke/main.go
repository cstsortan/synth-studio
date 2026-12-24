// agent-smoke asks a running server's song maker for one tiny song, through
// the real Claude API, and says whether one came back. It is the one check
// that cannot run in the tests (they never call the API): run it once after
// setting ANTHROPIC_API_KEY. `make agent-smoke` runs it against `make dev`.
//
// Environment:
//
//	SERVER_URL                   the server (default http://localhost:8080)
//	FIREBASE_AUTH_EMULATOR_HOST  the Auth emulator to sign in with (default 127.0.0.1:9099)
//	FIREBASE_API_KEY             instead: the Firebase web API key, to sign in to the real project
//	APP_CHECK_TOKEN              an App Check token, when the server enforces App Check
package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"time"
)

func env(name, fallback string) string {
	if v := os.Getenv(name); v != "" {
		return v
	}
	return fallback
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "agent-smoke: "+err.Error())
		os.Exit(1)
	}
}

func run() error {
	server := strings.TrimRight(env("SERVER_URL", "http://localhost:8080"), "/")
	client := &http.Client{Timeout: 10 * time.Minute}

	// Is the song maker there at all?
	var state struct {
		Configured bool `json:"configured"`
	}
	resp, err := client.Get(server + "/api/agent")
	if err != nil {
		return fmt.Errorf("the server at %s cannot be reached (start it with `make dev`): %w", server, err)
	}
	json.NewDecoder(resp.Body).Decode(&state)
	resp.Body.Close()
	if !state.Configured {
		return fmt.Errorf("the server at %s says the song maker is not set up: start it with ANTHROPIC_API_KEY set", server)
	}

	// Sign in as a new anonymous visitor, as the studio does.
	signUp := "http://" + env("FIREBASE_AUTH_EMULATOR_HOST", "127.0.0.1:9099") + "/identitytoolkit.googleapis.com/v1/accounts:signUp?key=demo-key"
	if key := os.Getenv("FIREBASE_API_KEY"); key != "" {
		signUp = "https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=" + key
	}
	resp, err = client.Post(signUp, "application/json", strings.NewReader(`{"returnSecureToken":true}`))
	if err != nil {
		return fmt.Errorf("signing in: %w", err)
	}
	var signedIn struct {
		IDToken string `json:"idToken"`
	}
	json.NewDecoder(resp.Body).Decode(&signedIn)
	resp.Body.Close()
	if signedIn.IDToken == "" {
		return fmt.Errorf("signing in gave no token (status %d)", resp.StatusCode)
	}

	body, _ := json.Marshal(map[string]string{"prompt": "A tiny test: four bars at 100 bpm, a kick on every beat and one long bass note. Nothing else."})
	req, _ := http.NewRequest("POST", server+"/api/agent", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+signedIn.IDToken)
	if token := os.Getenv("APP_CHECK_TOKEN"); token != "" {
		req.Header.Set("X-Firebase-AppCheck", token)
	}
	resp, err = client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		answer, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return fmt.Errorf("the server answered %d: %s", resp.StatusCode, bytes.TrimSpace(answer))
	}

	var last struct {
		Type    string          `json:"type"`
		Text    string          `json:"text"`
		Reply   string          `json:"reply"`
		Code    string          `json:"code"`
		Message string          `json:"message"`
		Song    json.RawMessage `json:"song"`
	}
	lines := bufio.NewScanner(resp.Body)
	lines.Buffer(nil, 1<<20)
	for lines.Scan() {
		last.Type = ""
		if err := json.Unmarshal(lines.Bytes(), &last); err != nil {
			return fmt.Errorf("a line that is not JSON: %s", lines.Text())
		}
		if last.Type == "status" {
			fmt.Println("  " + last.Text)
		}
	}
	switch {
	case last.Type == "error":
		return fmt.Errorf("%s: %s", last.Code, last.Message)
	case last.Type != "done":
		return fmt.Errorf("the answer ended without a last line")
	case len(last.Song) == 0 || string(last.Song) == "null":
		return fmt.Errorf("no song came back; the reply was: %s", last.Reply)
	}
	var song struct {
		Title  string `json:"title"`
		Tracks []any  `json:"tracks"`
	}
	json.Unmarshal(last.Song, &song)
	fmt.Printf("OK: %q, %d tracks. %s\n", song.Title, len(song.Tracks), last.Reply)
	return nil
}
