package store

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"os"
	"strings"
	"sync"
	"testing"
	"time"
)

// open gives a store on the Firestore emulator, or skips: these tests never
// touch a real database.
func open(t *testing.T) *Store {
	t.Helper()
	if os.Getenv("FIRESTORE_EMULATOR_HOST") == "" {
		t.Skip("FIRESTORE_EMULATOR_HOST is not set: the Firestore tests are skipped (run them with `make test`, which starts the emulator)")
	}
	database := os.Getenv("FIRESTORE_DATABASE")
	if database == "" {
		database = "synth-studio"
	}
	s, err := Open(context.Background(), "demo-synth-studio", database)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	return s
}

// unique is a name no other test run has used, so runs never see each other's documents.
func unique(prefix string) string {
	b := make([]byte, 8)
	rand.Read(b)
	return prefix + hex.EncodeToString(b)
}

// at moves the store's clock to a moment of a day in a far year that only this test uses.
func at(s *Store, day int, clock string) {
	t, err := time.Parse("2006-01-02 15:04", "2090-03-"+time.Date(0, 0, day, 0, 0, 0, 0, time.UTC).Format("02")+" "+clock)
	if err != nil {
		panic(err)
	}
	s.Now = func() time.Time { return t }
}

func TestSongRoundTrip(t *testing.T) {
	s := open(t)
	ctx := context.Background()
	song := `{"v":1,"title":"Round trip","bpm":100,"note":"` + strings.Repeat("la ", 5000) + `"}`

	id, err := s.CreateSong(ctx, Song{JSON: []byte(song), Title: "Round trip", Kind: "song", By: "site", Parent: "1111111111"})
	if err != nil {
		t.Fatal(err)
	}
	if !ValidID(id) {
		t.Fatalf("id %q is not ten base58 characters", id)
	}
	got, err := s.Song(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	if string(got.JSON) != song || got.Title != "Round trip" || got.Kind != "song" || got.By != "site" || got.Parent != "1111111111" || got.ID != id || got.Created.IsZero() {
		t.Fatalf("got %+v", got)
	}

	// The same song stored again is another song: ids are never reused or overwritten
	again, err := s.CreateSong(ctx, Song{JSON: []byte(song), Title: "Round trip", Kind: "song", By: "site"})
	if err != nil || again == id {
		t.Fatalf("second id %q, err %v", again, err)
	}
	// The stored document is the small one the design promises
	snap, err := s.db.Collection("songs").Doc(id).Get(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if z := snap.Data()["z"].([]byte); len(z) >= len(song)/10 {
		t.Errorf("the song is stored as %d bytes for %d of JSON: not compressed?", len(z), len(song))
	}

	for _, missing := range []string{"2222222222", "nope", "", "../songs/x", "0OIl0OIl0O"} {
		if _, err := s.Song(ctx, missing); !errors.Is(err, ErrNotFound) {
			t.Errorf("Song(%q): got %v, want ErrNotFound", missing, err)
		}
	}
}

func TestNewIDs(t *testing.T) {
	seen := map[string]bool{}
	for i := 0; i < 2000; i++ {
		id := newID()
		if !ValidID(id) || seen[id] {
			t.Fatalf("id %q is invalid or came twice", id)
		}
		seen[id] = true
	}
}

func TestAllowance(t *testing.T) {
	s := open(t)
	ctx := context.Background()
	uid := unique("user-")
	at(s, 1, "10:00")
	const limit = 5

	// Twenty requests at once from one person, spread over four instances of
	// the server: exactly five get a song. (Within an instance the requests
	// queue; between instances only the transaction keeps the count right.)
	instances := []*Store{s, open(t), open(t), open(t)}
	for _, instance := range instances {
		instance.Now = s.Now
	}
	var wg sync.WaitGroup
	var mu sync.Mutex
	won, refused := 0, 0
	for i := 0; i < 20; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, _, err := instances[i%len(instances)].Reserve(ctx, uid, limit)
			mu.Lock()
			defer mu.Unlock()
			switch {
			case err == nil:
				won++
			case errors.Is(err, ErrLimit):
				refused++
			default:
				t.Errorf("Reserve: %v", err)
			}
		}()
	}
	wg.Wait()
	if won != limit || refused != 20-limit {
		t.Fatalf("%d reservations succeeded and %d were refused; want %d and %d", won, refused, limit, 20-limit)
	}
	if used, err := s.Used(ctx, uid); err != nil || used != limit {
		t.Fatalf("used %d, %v", used, err)
	}

	// One is given back, and can be taken again: once
	if err := s.Refund(ctx, uid, s.Day()); err != nil {
		t.Fatal(err)
	}
	day, remaining, err := s.Reserve(ctx, uid, limit)
	if err != nil || remaining != 0 || day != "20900301" {
		t.Fatalf("after a refund: day %s, remaining %d, %v", day, remaining, err)
	}
	if _, _, err := s.Reserve(ctx, uid, limit); !errors.Is(err, ErrLimit) {
		t.Fatalf("got %v, want ErrLimit", err)
	}

	// Just before midnight UTC it is still the same day; just after, a new one
	at(s, 1, "23:59")
	if _, _, err := s.Reserve(ctx, uid, limit); !errors.Is(err, ErrLimit) {
		t.Fatalf("at 23:59: got %v, want ErrLimit", err)
	}
	at(s, 2, "00:00")
	day2, remaining, err := s.Reserve(ctx, uid, limit)
	if err != nil || remaining != limit-1 || day2 != "20900302" {
		t.Fatalf("the next day: day %s, remaining %d, %v", day2, remaining, err)
	}
	// A song that began yesterday is given back to yesterday
	if err := s.Refund(ctx, uid, day); err != nil {
		t.Fatal(err)
	}
	if used, _ := s.Used(ctx, uid); used != 1 {
		t.Errorf("today's count changed with yesterday's refund: %d", used)
	}
	at(s, 1, "12:00")
	if used, _ := s.Used(ctx, uid); used != limit-1 {
		t.Errorf("yesterday's count after the refund: %d, want %d", used, limit-1)
	}

	// Giving back what was never taken does nothing
	other := unique("user-")
	if err := s.Refund(ctx, other, s.Day()); err != nil {
		t.Fatal(err)
	}
	if used, _ := s.Used(ctx, other); used != 0 {
		t.Errorf("used %d after refunding nothing", used)
	}
}

func TestSpend(t *testing.T) {
	s := open(t)
	ctx := context.Background()
	// A day of its own, so that runs do not add up
	b := make([]byte, 2)
	rand.Read(b)
	day := time.Date(2100+int(b[0]), time.Month(1+int(b[1])%12), 1+int(b[1])%28, 12, 0, 0, 0, time.UTC)
	s.Now = func() time.Time { return day }
	if spent, _ := s.Spent(ctx, s.Day()); spent != 0 {
		t.Skipf("the day %s already has spend from an earlier run; run again", s.Day())
	}
	const limit = 10_000_000 // ten dollars
	const estimate = 600_000

	// Many songs at once: every one is booked, on whichever shard
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if _, err := s.ReserveSpend(ctx, estimate, limit); err != nil {
				t.Errorf("ReserveSpend: %v", err)
			}
		}()
	}
	wg.Wait()
	if spent, err := s.Spent(ctx, s.Day()); err != nil || spent != 8*estimate {
		t.Fatalf("spent %d, %v; want %d", spent, err, 8*estimate)
	}

	// A song that cost less than was set aside gives the rest back
	if err := s.AddSpend(ctx, s.Day(), 250_000-estimate); err != nil {
		t.Fatal(err)
	}
	if spent, _ := s.Spent(ctx, s.Day()); spent != 7*estimate+250_000 {
		t.Fatalf("after settling: %d", spent)
	}

	// Up to the limit and no further
	for {
		_, err := s.ReserveSpend(ctx, estimate, limit)
		if errors.Is(err, ErrCap) {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
	}
	spent, _ := s.Spent(ctx, s.Day())
	if spent > limit || spent+estimate <= limit {
		t.Fatalf("refused at %d of %d with an estimate of %d", spent, limit, estimate)
	}
	// A smaller song still fits
	if _, err := s.ReserveSpend(ctx, limit-spent, limit); err != nil {
		t.Fatalf("exactly the rest: %v", err)
	}
	if _, err := s.ReserveSpend(ctx, 1, limit); !errors.Is(err, ErrCap) {
		t.Fatalf("one more: got %v, want ErrCap", err)
	}
	// The next day starts from nothing
	s.Now = func() time.Time { return day.Add(24 * time.Hour) }
	if spent, _ := s.Spent(ctx, s.Day()); spent != 0 {
		t.Fatalf("the next day starts at %d", spent)
	}
}
