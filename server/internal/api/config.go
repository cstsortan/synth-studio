package api

import (
	"errors"
	"fmt"
	"net/url"
	"strconv"
	"strings"

	"synthstudio/server/internal/agent"
)

// Config is everything the server is told from outside, read once from the
// environment at start.
type Config struct {
	Port      string // PORT
	SiteURL   string // SITE_URL: where the studio is served; share links point there
	PublicURL string // PUBLIC_URL: where this server is reached; the MCP URL is built from it
	// AllowedOrigins are the web origins that may call /api (ALLOWED_ORIGINS,
	// comma separated), with the site's own origin always among them. When
	// ALLOWED_ORIGINS is not set, any localhost origin is allowed as well.
	AllowedOrigins []string
	AllowLocalhost bool

	Project  string // GOOGLE_CLOUD_PROJECT
	Database string // FIRESTORE_DATABASE: the named Firestore database
	Tenant   string // FIREBASE_TENANT_ID: when set, only this Identity Platform tenant's users are visitors

	AppCheckEnforce bool   // APP_CHECK_ENFORCE
	AppCheckAppID   string // APP_CHECK_APP_ID: when set, only this Firebase app's tokens pass

	AnthropicKey string // ANTHROPIC_API_KEY: without it the song maker is off
	Model        string // ANTHROPIC_MODEL
	Effort       string // ANTHROPIC_EFFORT
	Fallbacks    bool   // ANTHROPIC_FALLBACKS: "default" (on) or "off"

	DailyPerUser   int   // DAILY_GENERATIONS_PER_USER
	DailyCapMicros int64 // DAILY_SPEND_CAP_USD, in millionths of a dollar
	AgentMaxMicros int64 // AGENT_MAX_COST_USD: the most one request may cost
	Price          *agent.Price

	NodeBin      string // NODE_BIN
	FaustWorker  string // FAUST_WORKER: path to worker.mjs, when it is not where it is looked for
	FaustWorkers int    // FAUST_WORKERS

	XFFHops int            // XFF_HOPS: which X-Forwarded-For entry, counted from the right, is the client
	Rates   map[string]int // requests an hour, per address and kind of request
}

// The kinds of request that are limited per address, and how many an hour
// each address may make (RATE_<KIND>_PER_HOUR changes one).
var defaultRates = map[string]int{
	"read":   1200, // reading songs, the guide, the song maker's state
	"create": 30,   // storing a song from the site
	"agent":  20,   // asking the song maker
	// The three MCP limits are wide on purpose: claude.ai calls from
	// Anthropic's addresses, so everyone who connects their Claude that way
	// shares them. They still stop one address from hammering the compiler.
	"mcp":        3000, // any MCP request
	"mcp_create": 600,  // MCP tools that store a song
	"compile":    1200, // MCP compile_instrument: compiling without storing
}

// LoadConfig reads the configuration. getenv is os.Getenv.
func LoadConfig(getenv func(string) string) (Config, error) {
	var problems []string
	str := func(name, fallback string) string {
		if v := strings.TrimSpace(getenv(name)); v != "" {
			return v
		}
		return fallback
	}
	number := func(name string, fallback float64) float64 {
		v := strings.TrimSpace(getenv(name))
		if v == "" {
			return fallback
		}
		n, err := strconv.ParseFloat(v, 64)
		if err != nil || n < 0 {
			problems = append(problems, fmt.Sprintf("%s must be a number, zero or more (got %q)", name, v))
			return fallback
		}
		return n
	}
	site := func(name, fallback string) string {
		v := strings.TrimRight(str(name, fallback), "/")
		if u, err := url.Parse(v); err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
			problems = append(problems, fmt.Sprintf("%s must be an http(s) URL (got %q)", name, v))
		}
		return v
	}

	c := Config{
		Port:            str("PORT", "8080"),
		SiteURL:         site("SITE_URL", "http://localhost:5173"),
		PublicURL:       site("PUBLIC_URL", "http://localhost:8080"),
		Project:         str("GOOGLE_CLOUD_PROJECT", "demo-synth-studio"),
		Database:        str("FIRESTORE_DATABASE", "synth-studio"),
		Tenant:          str("FIREBASE_TENANT_ID", ""),
		AppCheckEnforce: str("APP_CHECK_ENFORCE", "false") == "true",
		AppCheckAppID:   str("APP_CHECK_APP_ID", ""),
		AnthropicKey:    str("ANTHROPIC_API_KEY", ""),
		Model:           str("ANTHROPIC_MODEL", "claude-opus-5-5"),
		Effort:          str("ANTHROPIC_EFFORT", "medium"),
		Fallbacks:       str("ANTHROPIC_FALLBACKS", "default") != "off",
		DailyPerUser:    int(number("DAILY_GENERATIONS_PER_USER", 5)),
		DailyCapMicros:  int64(number("DAILY_SPEND_CAP_USD", 10) * 1e6),
		AgentMaxMicros:  int64(number("AGENT_MAX_COST_USD", 0.60) * 1e6),
		NodeBin:         str("NODE_BIN", "node"),
		FaustWorker:     str("FAUST_WORKER", ""),
		FaustWorkers:    int(number("FAUST_WORKERS", 2)),
		XFFHops:         int(number("XFF_HOPS", 1)),
		Rates:           map[string]int{},
	}
	for kind, perHour := range defaultRates {
		c.Rates[kind] = int(number("RATE_"+strings.ToUpper(kind)+"_PER_HOUR", float64(perHour)))
	}
	if v := str("APP_CHECK_ENFORCE", "false"); v != "true" && v != "false" {
		problems = append(problems, fmt.Sprintf("APP_CHECK_ENFORCE must be true or false (got %q)", v))
	}
	if v := str("ANTHROPIC_FALLBACKS", "default"); v != "default" && v != "off" {
		problems = append(problems, fmt.Sprintf("ANTHROPIC_FALLBACKS must be default or off (got %q)", v))
	}

	// Prices are known per model; these four replace them all at once, for a
	// model or a price change the table does not have yet. The two cache
	// prices default to the usual ratios: a tenth of input to read, and
	// 1.25 times input to write.
	if getenv("PRICE_INPUT_PER_MTOK") != "" || getenv("PRICE_OUTPUT_PER_MTOK") != "" || getenv("PRICE_CACHE_READ_PER_MTOK") != "" || getenv("PRICE_CACHE_WRITE_PER_MTOK") != "" {
		in := number("PRICE_INPUT_PER_MTOK", -1)
		out := number("PRICE_OUTPUT_PER_MTOK", -1)
		if in < 0 || out < 0 {
			problems = append(problems, "PRICE_INPUT_PER_MTOK and PRICE_OUTPUT_PER_MTOK must both be set when any PRICE_* is")
		}
		c.Price = &agent.Price{In: in, Out: out, CacheRead: number("PRICE_CACHE_READ_PER_MTOK", in/10), CacheWrite: number("PRICE_CACHE_WRITE_PER_MTOK", in*1.25)}
	}

	if origins := str("ALLOWED_ORIGINS", ""); origins != "" {
		for _, o := range strings.Split(origins, ",") {
			if o = strings.TrimRight(strings.TrimSpace(o), "/"); o != "" {
				c.AllowedOrigins = append(c.AllowedOrigins, o)
			}
		}
	} else {
		c.AllowLocalhost = true
	}
	if u, err := url.Parse(c.SiteURL); err == nil && u.Host != "" {
		c.AllowedOrigins = append(c.AllowedOrigins, u.Scheme+"://"+u.Host)
	}

	// Which database and whose sign-ins: never guess. A demo project is only
	// ever the emulators; the emulators are never used on Cloud Run, where
	// the Auth emulator setting would make the server accept unsigned tokens.
	firestoreEmulator, authEmulator := str("FIRESTORE_EMULATOR_HOST", ""), str("FIREBASE_AUTH_EMULATOR_HOST", "")
	demo := strings.HasPrefix(c.Project, "demo-")
	switch {
	case demo && (firestoreEmulator == "" || authEmulator == ""):
		problems = append(problems, fmt.Sprintf("GOOGLE_CLOUD_PROJECT is %q, which is not a real project, so the emulators are needed: set FIRESTORE_EMULATOR_HOST and FIREBASE_AUTH_EMULATOR_HOST (`make dev` does), or set GOOGLE_CLOUD_PROJECT to the real project", c.Project))
	case getenv("K_SERVICE") != "" && (firestoreEmulator != "" || authEmulator != ""):
		problems = append(problems, "FIRESTORE_EMULATOR_HOST or FIREBASE_AUTH_EMULATOR_HOST is set on Cloud Run: the emulators are for development only, remove them")
	case (firestoreEmulator == "") != (authEmulator == ""):
		problems = append(problems, "only one of FIRESTORE_EMULATOR_HOST and FIREBASE_AUTH_EMULATOR_HOST is set: set both for development, or neither")
	}

	if c.DailyPerUser < 1 {
		problems = append(problems, "DAILY_GENERATIONS_PER_USER must be at least 1")
	}
	if c.FaustWorkers < 1 || c.FaustWorkers > 16 {
		problems = append(problems, "FAUST_WORKERS must be from 1 to 16")
	}
	if problems != nil {
		return c, errors.New("configuration:\n  " + strings.Join(problems, "\n  "))
	}
	return c, nil
}

// MCPURL is where Claude connects to this server.
func (c Config) MCPURL() string { return c.PublicURL + "/mcp" }
