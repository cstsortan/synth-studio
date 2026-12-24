package auth

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"strings"
	"testing"
)

// An anonymous visitor signs in with the Auth emulator, as the page does;
// the token it gets is accepted, and anything else is not.
func TestVerifyWithTheAuthEmulator(t *testing.T) {
	host := os.Getenv("FIREBASE_AUTH_EMULATOR_HOST")
	if host == "" {
		t.Skip("FIREBASE_AUTH_EMULATOR_HOST is not set: the sign-in test is skipped (run it with `make test`, which starts the emulator)")
	}
	ctx := context.Background()
	f, err := New(ctx, "demo-synth-studio", "")
	if err != nil {
		t.Fatal(err)
	}

	resp, err := http.Post("http://"+host+"/identitytoolkit.googleapis.com/v1/accounts:signUp?key=demo", "application/json", strings.NewReader(`{"returnSecureToken":true}`))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var signedUp struct{ IDToken, LocalID string }
	if err := json.NewDecoder(resp.Body).Decode(&signedUp); err != nil || signedUp.IDToken == "" {
		t.Fatalf("anonymous sign-up failed: status %d, %v", resp.StatusCode, err)
	}

	uid, err := f.Verify(ctx, signedUp.IDToken)
	if err != nil || uid == "" || uid != signedUp.LocalID {
		t.Fatalf("a real token: uid %q (want %q), err %v", uid, signedUp.LocalID, err)
	}

	// When the studio's visitors live in a tenant, a token from outside it is not one of theirs
	strict, err := New(ctx, "demo-synth-studio", "studio-tenant")
	if err != nil {
		t.Fatal(err)
	}
	if uid, err := strict.Verify(ctx, signedUp.IDToken); err == nil {
		t.Errorf("a token without the tenant was accepted as %q", uid)
	}

	// A token for a user the emulator never made, for another project, and noise
	header := "eyJhbGciOiJub25lIiwidHlwIjoiSldUIn0" // {"alg":"none","typ":"JWT"}
	for name, token := range map[string]string{
		"empty":           "",
		"noise":           "not-a-token",
		"three parts":     "a.b.c",
		"another project": header + ".eyJpc3MiOiJodHRwczovL3NlY3VyZXRva2VuLmdvb2dsZS5jb20vb3RoZXIiLCJhdWQiOiJvdGhlciIsInN1YiI6IngiLCJ1c2VyX2lkIjoieCIsImlhdCI6MTcwMDAwMDAwMCwiZXhwIjo0MTAwMDAwMDAwfQ.",
		"unknown user":    header + ".eyJpc3MiOiJodHRwczovL3NlY3VyZXRva2VuLmdvb2dsZS5jb20vZGVtby1zeW50aC1zdHVkaW8iLCJhdWQiOiJkZW1vLXN5bnRoLXN0dWRpbyIsInN1YiI6Im5vYm9keSIsInVzZXJfaWQiOiJub2JvZHkiLCJpYXQiOjE3MDAwMDAwMDAsImV4cCI6NDEwMDAwMDAwMH0.",
	} {
		if uid, err := f.Verify(ctx, token); err == nil {
			t.Errorf("%s: accepted as %q", name, uid)
		}
	}
}

func TestAppCheckRefusesAnEmptyToken(t *testing.T) {
	if err := (&AppCheck{}).Check(context.Background(), ""); err == nil {
		t.Error("an empty App Check token was accepted")
	}
}
