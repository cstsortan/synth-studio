// Package store keeps what the server has to remember, in Firestore: the
// songs people share, how many songs each person has had made today, and
// what the song maker has cost today.
//
// Everything is built so that no document is hot. A song is one small
// document under a random id; an allowance is one document per person and
// day; the day's spend is spread over ten documents. There are no counters
// shared by everyone, no sequential ids and no indexes to maintain.
//
// Only the server reads and writes here (firestore.rules denies browsers).
package store

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"hash/fnv"
	"io"
	mrand "math/rand/v2"
	"regexp"
	"strconv"
	"time"

	"cloud.google.com/go/firestore"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

var (
	ErrNotFound = errors.New("there is no such song")
	// ErrLimit: this person has had all of today's songs.
	ErrLimit = errors.New("today's songs are used up")
	// ErrCap: the song maker has spent what it may spend today.
	ErrCap = errors.New("today's budget is spent")
)

const (
	base58      = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
	idLength    = 10 // 58^10 is about 4e17: a guessed id finds nothing, a new one is free
	spendShards = 10
	// A stored song is at most 200,000 characters; this only stops a damaged
	// document from being unpacked without end.
	maxSongBytes = 4 << 20
)

var validID = regexp.MustCompile(`^[` + base58 + `]{10}$`)

// ValidID reports whether id could be the id of a song.
func ValidID(id string) bool { return validID.MatchString(id) }

// Store is the database.
type Store struct {
	db  *firestore.Client
	Now func() time.Time // the clock; tests move it

	// One person's requests arriving together all want the same allowance
	// document, and Firestore settles such a fight slowly: transactions wait
	// for each other, time out and start again. Within this process they
	// are lined up here instead, each person in one of these queues; between
	// instances the transaction still decides, as it must.
	queues [64]chan struct{}
}

// patience is how long one call to the database may take. Without it a
// database that cannot be reached keeps a request waiting for as long as
// the visitor does.
const patience = 15 * time.Second

// enter waits for a person's turn to change their allowance. leave ends it.
func (s *Store) enter(ctx context.Context, uid string) (leave func(), err error) {
	h := fnv.New32a()
	h.Write([]byte(uid))
	queue := s.queues[h.Sum32()%uint32(len(s.queues))]
	select {
	case queue <- struct{}{}:
		return func() { <-queue }, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// Open connects to a Firestore database of a project. database is the name
// of a named database, or "(default)". With FIRESTORE_EMULATOR_HOST set the
// client library talks to the emulator, without credentials.
func Open(ctx context.Context, project, database string) (*Store, error) {
	var db *firestore.Client
	var err error
	if database == "" || database == firestore.DefaultDatabaseID {
		db, err = firestore.NewClient(ctx, project)
	} else {
		db, err = firestore.NewClientWithDatabase(ctx, project, database)
	}
	if err != nil {
		return nil, fmt.Errorf("firestore: %w", err)
	}
	s := &Store{db: db, Now: time.Now}
	for i := range s.queues {
		s.queues[i] = make(chan struct{}, 1)
	}
	return s, nil
}

func (s *Store) Close() error { return s.db.Close() }

// Song is a stored song.
type Song struct {
	ID      string
	JSON    []byte // the canonical song
	Title   string
	Kind    string // "song", or "instrument" for one instrument with a demo
	By      string // who made it: "site", "agent" or "mcp"
	Parent  string // the song this one was edited from, if any
	Created time.Time
}

// songDoc is songs/{id}. Short field names: they are stored in every document.
type songDoc struct {
	Title   string    `firestore:"t"`
	Kind    string    `firestore:"k"`
	Zip     []byte    `firestore:"z"` // gzip of the canonical JSON
	Created time.Time `firestore:"c"`
	By      string    `firestore:"by"`
	Parent  string    `firestore:"p,omitempty"`
}

// CreateSong stores a song under a new random id and returns the id. Songs
// are never changed: an edit is stored as a new song that names its parent.
func (s *Store) CreateSong(ctx context.Context, song Song) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, patience)
	defer cancel()
	var zipped bytes.Buffer
	zw := gzip.NewWriter(&zipped)
	if _, err := zw.Write(song.JSON); err != nil {
		return "", err
	}
	if err := zw.Close(); err != nil {
		return "", err
	}
	doc := songDoc{Title: song.Title, Kind: song.Kind, Zip: zipped.Bytes(), Created: s.Now().UTC(), By: song.By, Parent: song.Parent}
	// Create fails if the id is taken, so one song can never replace another.
	// A collision is next to impossible; trying again costs nothing.
	for try := 0; try < 5; try++ {
		id := newID()
		_, err := s.db.Collection("songs").Doc(id).Create(ctx, doc)
		if status.Code(err) == codes.AlreadyExists {
			continue
		}
		if err != nil {
			return "", fmt.Errorf("storing the song: %w", err)
		}
		return id, nil
	}
	return "", errors.New("storing the song: no free id after five tries")
}

// Song reads a song. ErrNotFound if there is none with this id.
func (s *Store) Song(ctx context.Context, id string) (*Song, error) {
	ctx, cancel := context.WithTimeout(ctx, patience)
	defer cancel()
	if !ValidID(id) {
		return nil, ErrNotFound
	}
	snap, err := s.db.Collection("songs").Doc(id).Get(ctx)
	if status.Code(err) == codes.NotFound {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("reading the song: %w", err)
	}
	var doc songDoc
	if err := snap.DataTo(&doc); err != nil {
		return nil, fmt.Errorf("reading the song: %w", err)
	}
	zr, err := gzip.NewReader(bytes.NewReader(doc.Zip))
	if err != nil {
		return nil, fmt.Errorf("reading the song: %w", err)
	}
	raw, err := io.ReadAll(io.LimitReader(zr, maxSongBytes))
	if err != nil {
		return nil, fmt.Errorf("reading the song: %w", err)
	}
	return &Song{ID: id, JSON: raw, Title: doc.Title, Kind: doc.Kind, By: doc.By, Parent: doc.Parent, Created: doc.Created}, nil
}

func newID() string {
	id := make([]byte, 0, idLength)
	buf := make([]byte, 2*idLength)
	for len(id) < idLength {
		if _, err := rand.Read(buf); err != nil {
			panic(err) // the system has no randomness: nothing sensible can go on
		}
		for _, b := range buf {
			// 232 is the largest multiple of 58 below 256: bytes above it would
			// make the first letters a little more likely than the others
			if b < 232 && len(id) < idLength {
				id = append(id, base58[b%58])
			}
		}
	}
	return string(id)
}

// Day is the UTC day the clock shows, as allowances and spend are kept: 20261222.
func (s *Store) Day() string { return s.Now().UTC().Format("20060102") }

// allowanceDoc is allowances/{uid}_{day}.
type allowanceDoc struct {
	N   int       `firestore:"n"`   // songs made, or being made
	Exp time.Time `firestore:"exp"` // when the document may be deleted (a TTL policy can do it)
}

func (s *Store) allowance(uid, day string) *firestore.DocumentRef {
	return s.db.Collection("allowances").Doc(uid + "_" + day)
}

// Reserve takes one of today's songs for a person, before the song is made.
// It returns the day it was taken on (to give it back with Refund) and how
// many are left. ErrLimit if none is left.
//
// It is a transaction: however many requests one person sends at once,
// exactly limit of them get a song.
func (s *Store) Reserve(ctx context.Context, uid string, limit int) (day string, remaining int, err error) {
	ctx, cancel := context.WithTimeout(ctx, patience)
	defer cancel()
	day = s.Day()
	leave, err := s.enter(ctx, uid)
	if err != nil {
		return day, 0, fmt.Errorf("reserving a song: %w", err)
	}
	defer leave()
	ref := s.allowance(uid, day)
	exp := s.Now().UTC().Add(72 * time.Hour)
	err = s.db.RunTransaction(ctx, func(ctx context.Context, tx *firestore.Transaction) error {
		var doc allowanceDoc
		snap, err := tx.Get(ref)
		if err != nil && status.Code(err) != codes.NotFound {
			return err
		}
		if err == nil {
			if err := snap.DataTo(&doc); err != nil {
				return err
			}
		}
		if doc.N >= limit {
			return ErrLimit
		}
		remaining = limit - doc.N - 1
		return tx.Set(ref, allowanceDoc{N: doc.N + 1, Exp: exp})
	}, firestore.MaxAttempts(20)) // requests of one person on several instances at once all want this document
	if err != nil {
		if errors.Is(err, ErrLimit) {
			return day, 0, ErrLimit
		}
		return day, 0, fmt.Errorf("reserving a song: %w", err)
	}
	return day, remaining, nil
}

// Refund gives back a song taken with Reserve, when none came out.
func (s *Store) Refund(ctx context.Context, uid, day string) error {
	ctx, cancel := context.WithTimeout(ctx, patience)
	defer cancel()
	leave, err := s.enter(ctx, uid)
	if err != nil {
		return fmt.Errorf("giving a song back: %w", err)
	}
	defer leave()
	ref := s.allowance(uid, day)
	err = s.db.RunTransaction(ctx, func(ctx context.Context, tx *firestore.Transaction) error {
		snap, err := tx.Get(ref)
		if status.Code(err) == codes.NotFound {
			return nil
		}
		if err != nil {
			return err
		}
		var doc allowanceDoc
		if err := snap.DataTo(&doc); err != nil {
			return err
		}
		if doc.N <= 0 {
			return nil
		}
		return tx.Update(ref, []firestore.Update{{Path: "n", Value: doc.N - 1}})
	}, firestore.MaxAttempts(20))
	if err != nil {
		return fmt.Errorf("giving a song back: %w", err)
	}
	return nil
}

// Used is how many of today's songs a person has had.
func (s *Store) Used(ctx context.Context, uid string) (int, error) {
	ctx, cancel := context.WithTimeout(ctx, patience)
	defer cancel()
	snap, err := s.allowance(uid, s.Day()).Get(ctx)
	if status.Code(err) == codes.NotFound {
		return 0, nil
	}
	if err != nil {
		return 0, fmt.Errorf("reading the allowance: %w", err)
	}
	var doc allowanceDoc
	if err := snap.DataTo(&doc); err != nil {
		return 0, err
	}
	return doc.N, nil
}

func (s *Store) shard(day string, n int) *firestore.DocumentRef {
	return s.db.Collection("spend").Doc(day).Collection("shards").Doc(strconv.Itoa(n))
}

// Spent is what the song maker has spent on a day, in millionths of a
// dollar: the sum of the day's shards.
func (s *Store) Spent(ctx context.Context, day string) (int64, error) {
	ctx, cancel := context.WithTimeout(ctx, patience)
	defer cancel()
	refs := make([]*firestore.DocumentRef, spendShards)
	for i := range refs {
		refs[i] = s.shard(day, i)
	}
	snaps, err := s.db.GetAll(ctx, refs)
	if err != nil {
		return 0, fmt.Errorf("reading the spend: %w", err)
	}
	var total int64
	for _, snap := range snaps {
		if !snap.Exists() {
			continue
		}
		if micros, ok := snap.Data()["micros"].(int64); ok {
			total += micros
		}
	}
	return total, nil
}

// Room says whether micros more still fit in today's budget under limit:
// what ReserveSpend checks, without booking anything.
func (s *Store) Room(ctx context.Context, micros, limit int64) (bool, error) {
	spent, err := s.Spent(ctx, s.Day())
	if err != nil {
		return false, err
	}
	return spent+micros <= limit, nil
}

// ReserveSpend sets micros aside from today's budget before a song is made,
// and returns the day it was booked on. ErrCap if the day's spend plus
// micros would pass limit.
//
// The check and the booking are two steps, not one transaction: a
// transaction over the shards would make them one hot spot again. So
// requests that arrive in the same instant can each see room and each book,
// and the day can end above the limit by at most
// (requests in flight at that instant - 1) x micros. With the per-address
// rate limits that is a few dollars at the very worst, once.
func (s *Store) ReserveSpend(ctx context.Context, micros, limit int64) (day string, err error) {
	day = s.Day()
	spent, err := s.Spent(ctx, day)
	if err != nil {
		return day, err
	}
	if spent+micros > limit {
		return day, ErrCap
	}
	return day, s.AddSpend(ctx, day, micros)
}

// AddSpend adds micros (which may be negative) to a day's spend. After a
// song, it is called with what the song really cost minus what was set aside.
func (s *Store) AddSpend(ctx context.Context, day string, micros int64) error {
	ctx, cancel := context.WithTimeout(ctx, patience)
	defer cancel()
	if micros == 0 {
		return nil
	}
	// A random shard, and an increment the database applies itself: no read,
	// no transaction, and writes from many instances do not meet.
	_, err := s.shard(day, mrand.IntN(spendShards)).Set(ctx, map[string]any{"micros": firestore.Increment(micros)}, firestore.MergeAll)
	if err != nil {
		return fmt.Errorf("booking the spend: %w", err)
	}
	return nil
}
