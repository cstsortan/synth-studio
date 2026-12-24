#!/bin/sh
# The server and the studio, for development. Run by `make dev`, inside
# `firebase emulators:exec`, which starts the emulators first and tells this
# script where they are. Ctrl-C stops everything.
set -eu
cd "$(dirname "$0")/.."

if [ -z "${FIRESTORE_EMULATOR_HOST:-}" ] || [ -z "${FIREBASE_AUTH_EMULATOR_HOST:-}" ]; then
	echo "Run this with: make dev" >&2
	exit 1
fi

PORT="${PORT:-8080}"
VITE_PORT="${VITE_PORT:-5173}"

go build -o bin/server ./server

if [ ! -x node_modules/.bin/vite ]; then
	echo "node_modules is missing: run npm ci first" >&2
	exit 1
fi

server=""
vite=""
# Stops whatever was started, and ends this script with the given status.
stop() {
	trap - INT TERM EXIT
	# "|| true": one of the two may be gone already, and under "set -e" a
	# kill that fails would end this script before the other one is stopped.
	[ -z "$vite" ] || kill "$vite" 2>/dev/null || true
	[ -z "$server" ] || kill "$server" 2>/dev/null || true
	wait 2>/dev/null || true
	exit "$1"
}
trap 'stop 0' INT TERM
trap 'stop $?' EXIT

PORT="$PORT" \
	SITE_URL="http://localhost:$VITE_PORT" \
	PUBLIC_URL="http://localhost:$PORT" \
	GOOGLE_CLOUD_PROJECT=demo-synth-studio \
	./bin/server &
server=$!

# The studio is told where the server and the Auth emulator are.
VITE_API_URL="http://localhost:$PORT" \
	VITE_FIREBASE_AUTH_EMULATOR="http://$FIREBASE_AUTH_EMULATOR_HOST" \
	node_modules/.bin/vite --port "$VITE_PORT" --strictPort &
vite=$!

if [ -n "${ANTHROPIC_API_KEY:-}" ]; then maker="on"; else maker="off (ANTHROPIC_API_KEY is not set)"; fi
cat <<MSG

  Studio      http://localhost:$VITE_PORT
  Server      http://localhost:$PORT   (guide: /api/guide)
  MCP         http://localhost:$PORT/mcp
  Song maker  $maker
  Emulators   Firestore $FIRESTORE_EMULATOR_HOST, Auth $FIREBASE_AUTH_EMULATOR_HOST

  Ctrl-C stops everything.

MSG

# Until either one stops; then the other is stopped too.
while kill -0 "$server" 2>/dev/null && kill -0 "$vite" 2>/dev/null; do
	sleep 1
done
if kill -0 "$server" 2>/dev/null; then stopped="The studio (Vite)"; else stopped="The server"; fi
echo "$stopped stopped; see above for why. Stopping the rest." >&2
stop 1
