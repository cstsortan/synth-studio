# Synth studio: the studio (Vite) and its server (Go).
#
#   make dev          everything, locally: Firebase emulators, the server, the studio
#   make test         every test, the ones that need the emulators included
#   make build        the server, as bin/server
#   make agent-smoke  one small real song from the song maker (needs ANTHROPIC_API_KEY)
#
# Nothing here touches a real Google Cloud project: the emulators run as the
# made-up project demo-synth-studio.

# The Firebase CLI, or npx's copy of it when it is not installed.
FIREBASE := $(shell command -v firebase 2>/dev/null || echo "npx --yes firebase-tools")
# Starts the Firestore (8088) and Auth (9099) emulators, runs one command
# with them, and stops them. `make dev` and `make test` both use those two
# ports, so they cannot run at the same time.
WITH_EMULATORS := $(FIREBASE) emulators:exec --only firestore,auth --project demo-synth-studio

.PHONY: dev test build agent-smoke

# One command, stopped with Ctrl-C. Works without ANTHROPIC_API_KEY (the song
# maker then says it is not set up); set it in the environment to use it.
# Other ports: make dev PORT=8081 VITE_PORT=5174
dev:
	$(WITH_EMULATORS) ./scripts/dev.sh

test:
	npm test
	go vet ./...
	$(WITH_EMULATORS) 'go test -count=1 ./... && node --test "test/emulator/*.test.ts"'

build:
	go build -o bin/server ./server

# For whoever deploys, once: asks the running server (make dev, with
# ANTHROPIC_API_KEY set) for one tiny song, through the real Claude API.
# It costs a few cents. See docs/deploy.md for running it against a deployed server.
agent-smoke:
	go run ./server/cmd/agent-smoke
