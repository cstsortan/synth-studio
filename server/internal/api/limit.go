package api

import (
	"net"
	"net/http"
	"net/netip"
	"strings"
	"sync"
	"time"
)

// limiter holds every address to so many requests an hour, per kind of
// request. Each address has a bucket per kind that holds up to an hour's
// worth of requests and fills at an even pace, so a visitor can spend their
// hour in a burst but not more than that.
//
// ponytail: the buckets live in this process. With several instances each
// has its own, so the real limit is this one times the number of instances,
// and a restart forgets them. That is enough to stop one address from
// running up a bill; if it stops being enough, put Cloud Armor in front or
// keep the buckets in Firestore.
type limiter struct {
	perHour map[string]int
	now     func() time.Time

	mu      sync.Mutex
	buckets map[string]*bucket
	swept   time.Time
}

type bucket struct {
	tokens float64
	at     time.Time
}

func newLimiter(perHour map[string]int, now func() time.Time) *limiter {
	return &limiter{perHour: perHour, now: now, buckets: map[string]*bucket{}, swept: now()}
}

// allow takes one request of a kind from an address. When there is none
// left it says how long until there is.
func (l *limiter) allow(kind, address string) (ok bool, wait time.Duration) {
	perHour := float64(l.perHour[kind])
	if perHour <= 0 {
		return false, time.Hour
	}
	now := l.now()
	l.mu.Lock()
	defer l.mu.Unlock()
	// Buckets nobody has touched for an hour are full again: forget them.
	if now.Sub(l.swept) > 10*time.Minute {
		for key, b := range l.buckets {
			if now.Sub(b.at) > time.Hour {
				delete(l.buckets, key)
			}
		}
		l.swept = now
	}
	key := kind + " " + address
	b := l.buckets[key]
	if b == nil {
		b = &bucket{tokens: perHour, at: now}
		l.buckets[key] = b
	}
	b.tokens = min(perHour, b.tokens+now.Sub(b.at).Hours()*perHour)
	b.at = now
	if b.tokens < 1 {
		return false, time.Duration((1 - b.tokens) / perHour * float64(time.Hour))
	}
	b.tokens--
	return true, 0
}

// clientAddress is who a request is from, as far as it can be known.
//
// Behind Cloud Run every request comes from Google's front end, which
// appends the address it saw to X-Forwarded-For; anything before that was
// written by the client and may be a lie. So the entry counted hops from the
// right is taken: 1 on Cloud Run alone, 2 with one more proxy in front
// (Cloudflare, a load balancer). 0 means: do not read the header at all.
//
// IPv6 addresses are cut to their /64: one subscriber usually has a whole
// /64 and could otherwise use a new address for every request.
func clientAddress(r *http.Request, hops int) string {
	address := r.RemoteAddr
	if host, _, err := net.SplitHostPort(address); err == nil {
		address = host
	}
	if hops > 0 {
		var entries []string
		for _, header := range r.Header.Values("X-Forwarded-For") {
			for _, entry := range strings.Split(header, ",") {
				if entry = strings.TrimSpace(entry); entry != "" {
					entries = append(entries, entry)
				}
			}
		}
		if len(entries) >= hops {
			address = entries[len(entries)-hops]
		}
	}
	ip, err := netip.ParseAddr(address)
	if err != nil {
		return address
	}
	ip = ip.Unmap()
	if ip.Is6() {
		if prefix, err := ip.Prefix(64); err == nil {
			return prefix.String()
		}
	}
	return ip.String()
}
