// Package auth says who is asking. A visitor of the studio is signed in
// anonymously with Firebase; the page sends the ID token it got, and
// optionally an App Check token that shows the request comes from the real
// site. Both are verified here, on the server, with the Firebase Admin SDK.
package auth

import (
	"context"
	"errors"
	"fmt"
	"sync"

	firebase "firebase.google.com/go/v4"
	"firebase.google.com/go/v4/appcheck"
	fbauth "firebase.google.com/go/v4/auth"
)

// Firebase verifies Firebase ID tokens.
type Firebase struct {
	app    *firebase.App
	client *fbauth.Client
	tenant string // when set, only users of this Identity Platform tenant are accepted
}

// New prepares verification for a project. With FIREBASE_AUTH_EMULATOR_HOST
// set, the Admin SDK checks tokens with the Auth emulator instead of Google
// and accepts the unsigned tokens the emulator issues: never set it in
// production (the server's configuration refuses to start on Cloud Run if it
// is).
//
// tenant is the Identity Platform tenant the studio's visitors are kept in,
// when the project is shared with other apps; empty means the project's own
// users.
func New(ctx context.Context, project, tenant string) (*Firebase, error) {
	app, err := firebase.NewApp(ctx, &firebase.Config{ProjectID: project})
	if err != nil {
		return nil, fmt.Errorf("firebase: %w", err)
	}
	client, err := app.Auth(ctx)
	if err != nil {
		return nil, fmt.Errorf("firebase auth: %w", err)
	}
	return &Firebase{app: app, client: client, tenant: tenant}, nil
}

// Verify checks an ID token (signature, project, expiry) and returns the
// user's id.
func (f *Firebase) Verify(ctx context.Context, idToken string) (uid string, err error) {
	if idToken == "" {
		return "", errors.New("no ID token")
	}
	token, err := f.client.VerifyIDToken(ctx, idToken)
	if err != nil {
		return "", err
	}
	// A token of the same project, but of another app's users.
	if f.tenant != "" && token.Firebase.Tenant != f.tenant {
		return "", fmt.Errorf("ID token of another tenant (%q)", token.Firebase.Tenant)
	}
	return token.UID, nil
}

// AppCheck verifies App Check tokens of the same project.
func (f *Firebase) AppCheck(appID string) *AppCheck { return &AppCheck{app: f.app, appID: appID} }

// AppCheck verifies Firebase App Check tokens.
type AppCheck struct {
	app   *firebase.App
	appID string // when set, only tokens of this Firebase app are accepted

	mu     sync.Mutex
	client *appcheck.Client
}

// Check verifies an App Check token.
func (a *AppCheck) Check(_ context.Context, token string) error {
	if token == "" {
		return errors.New("no App Check token")
	}
	client, err := a.get()
	if err != nil {
		return err
	}
	decoded, err := client.VerifyToken(token)
	if err != nil {
		return err
	}
	// App Check tokens are good for the whole Firebase project. If other apps
	// live in the same project, this keeps theirs out.
	if a.appID != "" && decoded.AppID != a.appID {
		return fmt.Errorf("App Check token of another app (%s)", decoded.AppID)
	}
	return nil
}

// get makes the client on first use, not at start: making it downloads
// Google's signing keys, which should neither slow a cold start nor stop the
// server from starting when that download fails. A failure is tried again on
// the next request.
func (a *AppCheck) get() (*appcheck.Client, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.client == nil {
		client, err := a.app.AppCheck(context.Background()) // it keeps refreshing the keys: not tied to one request
		if err != nil {
			return nil, fmt.Errorf("app check: %w", err)
		}
		a.client = client
	}
	return a.client, nil
}
