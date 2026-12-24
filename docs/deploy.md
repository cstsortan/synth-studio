# Deploying Synth studio

Two things are deployed:

- **The studio**: a static site, served by a Cloudflare Worker (static assets, and a few lines for addresses that are no file), at `synth-studio.tsortanidis.app`.
- **The server**: one Go service on Cloud Run, at `synth-mcp.tsortanidis.app`. It stores and serves shared songs, runs the song maker, and is the MCP server (`/mcp`).

The server keeps its data in Firestore and verifies visitors with Firebase. Everything is in one Google Cloud project.

This file is how the live deployment was made, in December 2026, with the owner's own identifiers taken out. Where a command or a value needs one, a placeholder stands in its place; put your own there before you run anything:

| Placeholder | What goes there |
| --- | --- |
| `<your-project-id>` | the Google Cloud project's id (the same project is the Firebase project) |
| `<your-secret-name>` | the Secret Manager secret that holds the Anthropic API key |
| `<your-firebase-app-id>` | the Firebase web app's id (`1:…:web:…`), known after section 2 |
| `<your-tenant-id>` | the Identity Platform tenant's id, known after section 2; only where the project is shared |
| `<your-recaptcha-site-key>` | the reCAPTCHA key made for App Check in section 2 |
| `<your-cloudflare-account-id>` | the Cloudflare account the site's zone is on |

The two addresses, `synth-studio.tsortanidis.app` and `synth-mcp.tsortanidis.app`, are the live site's: replace them with your own as well.

Locally the server only ever talks to the emulators (`make dev`, `make test`).

The live deployment's project is shared with other apps. Everything below is made so that it touches only things named `synth-studio`; the last section lists what exists.

## 1. Firestore

The server uses a named database, `synth-studio`, so that it shares nothing with whatever else lives in the project's `(default)` database.

Create it, in the `eur3` multi-region, in Native mode:

```sh
gcloud firestore databases create --project=<your-project-id> \
  --database=synth-studio --location=eur3 --type=firestore-native
```

Deploy the rules. `firestore.rules` denies every read and write from browsers; only the server, with its service account, reads and writes.

```sh
node scripts/rules.mjs <your-project-id> synth-studio
```

The script uploads `firestore.rules` and points one release at it, `cloud.firestore/synth-studio`, the rules of that database. It cannot touch the rules of `(default)` (the release named `cloud.firestore`): it refuses that name. It uses your `gcloud` sign-in. (`firebase deploy --only firestore:rules` reads the same database name from `firebase.json`, but its dry run does not say which database it is about to change, so the script is what was used.)

What the server keeps there (no indexes are needed):

| Collection | Document | Holds |
| --- | --- | --- |
| `songs` | a random 10-character id | `t` title, `k` kind (`song` or `instrument`), `z` the song (gzipped JSON), `c` created, `by` (`site` or `mcp`), `p` parent id |
| `allowances` | `{uid}_{YYYYMMDD}` | `n` songs made that day (UTC), `exp` when the document may go |
| `spend/{YYYYMMDD}/shards` | `0` to `9` | `micros`: what the song maker cost that day, in millionths of a dollar, spread over ten documents |

Optional: a TTL policy that deletes allowance documents three days after their day. Without it they stay; they are small.

```sh
gcloud firestore fields ttls update exp --project=<your-project-id> \
  --database=synth-studio --collection-group=allowances --enable-ttl
```

(Or in the console: Databases, `synth-studio`, Time-to-live, Create policy, collection group `allowances`, field `exp`.)

## 2. Firebase: sign-in and App Check

The project must be a Firebase project with a web app registered for the studio:

```sh
firebase apps:create WEB "Synth studio" --project <your-project-id>
firebase apps:sdkconfig WEB <your-firebase-app-id> --project <your-project-id>   # apiKey, appId, authDomain for the build
```

### Anonymous sign-in, in a tenant of its own

Each visitor is signed in anonymously by the page; the server counts a visitor's songs per day by that user id.

Sign-in methods are a setting of the whole project, and other apps sign their users in to this one. So anonymous sign-in is not turned on for the project. The studio has an Identity Platform tenant instead, in which anonymous is the only way to sign in:

```sh
curl -X POST "https://identitytoolkit.googleapis.com/v2/projects/<your-project-id>/tenants" \
  -H "Authorization: Bearer $(gcloud auth print-access-token)" -H "x-goog-user-project: <your-project-id>" \
  -H "Content-Type: application/json" \
  -d '{"displayName":"synth-studio","enableAnonymousUser":true,"allowPasswordSignup":false}'
```

The answer's `name` ends in the tenant id. It goes to the page as `VITE_FIREBASE_TENANT_ID` and to the server as `FIREBASE_TENANT_ID`; with that set, the server accepts only ID tokens of that tenant, so a user of another app in the project is not a visitor here, and the studio's visitors are not users there.

In a project of its own none of this is needed: turn on Anonymous under Authentication, Sign-in method, and leave both tenant variables unset.

### App Check

Register the web app with a reCAPTCHA provider (Enterprise, or v3). With Enterprise:

```sh
gcloud services enable firebaseappcheck.googleapis.com recaptchaenterprise.googleapis.com --project=<your-project-id>
gcloud recaptcha keys create --project=<your-project-id> --display-name="Synth studio App Check" \
  --web --integration-type=score --domains=synth-studio.tsortanidis.app
curl -X PATCH "https://firebaseappcheck.googleapis.com/v1/projects/<your-project-id>/apps/<your-firebase-app-id>/recaptchaEnterpriseConfig?updateMask=siteKey" \
  -H "Authorization: Bearer $(gcloud auth print-access-token)" -H "x-goog-user-project: <your-project-id>" \
  -H "Content-Type: application/json" -d '{"siteKey":"<your-recaptcha-site-key>"}'
```

The site key goes into the studio's build (see "Client build variables"). On the server set `APP_CHECK_ENFORCE=true`, and `APP_CHECK_APP_ID` to the web app's id: App Check tokens are valid project-wide, and this keeps those of the project's other apps out. App Check is required only for `POST /api/agent`, the one endpoint that spends money.

Do not turn on App Check enforcement for Firestore, Authentication or Storage in the Firebase console for this: that switch is for the whole project and would lock the other apps' users out. The server does its own check.

## 3. The server on Cloud Run

### Service account

Give the service its own service account, with two roles and nothing else:

- `roles/datastore.user` on the project, with a condition that limits it to the one database.
- `roles/secretmanager.secretAccessor` on the one secret that holds the Anthropic API key, not on the project.

```sh
SA=synth-studio@<your-project-id>.iam.gserviceaccount.com
gcloud iam service-accounts create synth-studio --project=<your-project-id> --display-name="Synth studio server"
gcloud projects add-iam-policy-binding <your-project-id> --member="serviceAccount:$SA" --role=roles/datastore.user \
  --condition='expression=resource.name=="projects/<your-project-id>/databases/synth-studio",title=synth-studio-database-only'
gcloud secrets add-iam-policy-binding <your-secret-name> --project=<your-project-id> \
  --member="serviceAccount:$SA" --role=roles/secretmanager.secretAccessor
```

Verifying Firebase ID tokens and App Check tokens needs no role: the server checks them against Google's public keys and the project id.

### The image

`Dockerfile` builds it: a static Go binary, and a Node 22 runtime with the one npm package the server runs (`@grame/faustwasm`, the Faust compiler, the same build the studio uses in the browser). The server starts two Node helper processes that compile and test-play instruments. A Faust source cannot read the host's files or reach the network: the compiler runs as WebAssembly with its own in-memory file system, and the server refuses sources that import anything but the standard library.

### Settings

| Setting | Value | Why |
| --- | --- | --- |
| Region | `europe-west1` | next to the `eur3` database |
| Access | allow unauthenticated | it is a public API; it checks visitors itself |
| Min instances | 0 | it starts fast: the listener is up before the compiler has loaded |
| Max instances | 3 | bounds cost; also, the per-address rate limits are per instance |
| Concurrency | 80 | most requests are small; song maker requests mostly wait |
| CPU | 1 | |
| Memory | 1 GiB | each compiler process uses about 180 MB after normal use, and more while compiling a large instrument before the 15-second limit stops it |
| Request timeout | 600 s | a song maker request may take up to 8 minutes |
| Startup CPU boost | on | the compiler loads faster on a cold start |

### Environment

Required in production:

| Variable | Value |
| --- | --- |
| `GOOGLE_CLOUD_PROJECT` | `<your-project-id>`. Cloud Run does not set it. Without it the server takes the made-up project `demo-synth-studio` and refuses to start, rather than guess. |
| `SITE_URL` | `https://synth-studio.tsortanidis.app`. Share links point here, and this origin may call the API. |
| `PUBLIC_URL` | `https://synth-mcp.tsortanidis.app`. The MCP address shown to visitors is built from it. |
| `ANTHROPIC_API_KEY` | from Secret Manager: the secret `<your-secret-name>`, exposed as this environment variable. Never put the key anywhere else. Without it everything works except the song maker, which says it is not set up. |
| `APP_CHECK_ENFORCE` | `true` |
| `APP_CHECK_APP_ID` | the Firebase web app's id. Needed here because other apps live in the project. |
| `FIREBASE_TENANT_ID` | the tenant's id. Needed here for the same reason; see section 2. |

Optional, with their defaults:

| Variable | Default | What it is |
| --- | --- | --- |
| `PORT` | `8080` | Cloud Run sets it |
| `FIRESTORE_DATABASE` | `synth-studio` | the named database |
| `ALLOWED_ORIGINS` | none | further origins that may call `/api`, comma separated. `SITE_URL`'s origin is always allowed. When this is unset, `http://localhost:*` and `http://127.0.0.1:*` are allowed too (for development): set it in production, to the site's origin, to turn that off. |
| `APP_CHECK_APP_ID` | none | accept App Check tokens of this Firebase app only |
| `FIREBASE_TENANT_ID` | none | accept ID tokens of this Identity Platform tenant only |
| `ANTHROPIC_MODEL` | `claude-opus-5-5` | the song maker's model |
| `ANTHROPIC_EFFORT` | `medium` | `low`, `medium`, `high`, `xhigh` or `max` |
| `ANTHROPIC_FALLBACKS` | `default` | `off` turns off Anthropic's server-side fallback to another model when the first declines or is overloaded |
| `DAILY_GENERATIONS_PER_USER` | `5` | songs a visitor may have made per UTC day |
| `DAILY_SPEND_CAP_USD` | `10` | what the song maker may cost per UTC day, everyone together |
| `AGENT_MAX_COST_USD` | `0.60` | the most one request may cost; also what is set aside per request against the daily cap |
| `PRICE_INPUT_PER_MTOK`, `PRICE_OUTPUT_PER_MTOK`, `PRICE_CACHE_READ_PER_MTOK`, `PRICE_CACHE_WRITE_PER_MTOK` | none | replace the built-in price table (USD per million tokens), for a model or a price it does not know. Input and output must both be given. |
| `FAUST_WORKERS` | `2` | compiler processes |
| `NODE_BIN` | `node` | the Node binary |
| `FAUST_WORKER` | found next to the binary | path of `server/faustc/worker.mjs` |
| `XFF_HOPS` | `1` | see below |
| `RATE_READ_PER_HOUR` | `1200` | per address: reading songs, the guide, the song maker's state |
| `RATE_CREATE_PER_HOUR` | `30` | per address: `POST /api/songs` |
| `RATE_AGENT_PER_HOUR` | `20` | per address: `POST /api/agent` |
| `RATE_MCP_PER_HOUR` | `3000` | per address: MCP requests of any kind |
| `RATE_MCP_CREATE_PER_HOUR` | `600` | per address: MCP tools that store a song |
| `RATE_COMPILE_PER_HOUR` | `1200` | per address: the MCP tool `compile_instrument` |

Never set `FIRESTORE_EMULATOR_HOST` or `FIREBASE_AUTH_EMULATOR_HOST` on Cloud Run: with the Auth emulator setting the server would accept unsigned tokens. It refuses to start if either is set there.

### Deploy

```sh
gcloud run deploy synth-studio --project=<your-project-id> --region=europe-west1 \
  --source=. \
  --service-account=synth-studio@<your-project-id>.iam.gserviceaccount.com \
  --allow-unauthenticated \
  --min-instances=0 --max-instances=3 --concurrency=80 \
  --cpu=1 --memory=1Gi --timeout=600 --cpu-boost \
  --set-env-vars=GOOGLE_CLOUD_PROJECT=<your-project-id>,SITE_URL=https://synth-studio.tsortanidis.app,PUBLIC_URL=https://synth-mcp.tsortanidis.app,ALLOWED_ORIGINS=https://synth-studio.tsortanidis.app,APP_CHECK_ENFORCE=true,APP_CHECK_APP_ID=<your-firebase-app-id>,FIREBASE_TENANT_ID=<your-tenant-id> \
  --set-secrets=ANTHROPIC_API_KEY=<your-secret-name>:latest
```

`--source=.` uploads the source and builds the image from the `Dockerfile` with Cloud Build. The upload follows `.gitignore` (so `node_modules` stays behind); `.dockerignore` then keeps the build itself to the few files it needs. Pin the secret to a version number instead of `latest` if you want a new key to take effect only on a deliberate deploy. The build takes about four minutes.

The health check is `GET /health`. Not `/healthz`: Cloud Run keeps that path for itself and answers it with its own 404 before the request reaches the server.

### Whose address a request comes from (`XFF_HOPS`)

The per-address limits need the visitor's address. Every proxy in front of the service appends the address it saw to `X-Forwarded-For`; anything further left was written by the client and can be forged. `XFF_HOPS` says which entry, counted from the right, is the visitor:

- `1` (the default): the service is reached directly, at its `run.app` address or a domain mapped to it.
- `2`: one more proxy is in front, such as Cloudflare's proxy on the DNS record. A Google external Application Load Balancer appends two entries (the client, then itself), so behind one the visitor is also entry `2`.

Check it once after deploying: send more than 30 `POST /api/songs` within an hour from one machine, and read the `address` in the `rate limited` log line. It must be your own public address. If it is a proxy's, raise `XFF_HOPS` by one; set too low, everyone behind that proxy shares one allowance; set too high, a client can forge its address.

The limits are kept in memory, per instance. They stop one address from running up a bill; they are not a firewall.

One consequence to know: claude.ai reaches the MCP server from Anthropic's addresses, not from each person's own, so everyone using it that way shares the three MCP allowances. That is why their defaults are much wider than the site's (a session that makes one song is about twenty calls, three of them stored songs). Raise `RATE_MCP_PER_HOUR`, `RATE_MCP_CREATE_PER_HOUR` and `RATE_COMPILE_PER_HOUR` further if they become a limit, or lower them if one address abuses them. MCP calls cost compute and storage only, never Claude tokens.

## 4. The studio on Cloudflare

The studio is a Cloudflare Worker: the static files of `dist/`, and a few lines of code (`worker.js`) for addresses that are no file. `wrangler.jsonc` names the Worker `synth-studio`, the directory `dist`, the script and the custom domain. Three small files decide what is answered:

- `public/_redirects` answers a share link, `/s/{id}`, with the page (status 200, the address stays); the page reads the id and asks the server for the song. On a host that cannot do that, links of the form `/?s={id}` open the same song.
- `public/_headers` lets browsers keep the files under `/static/` for a year (`immutable`): their names hold a hash of their content. It also says that the Faust libraries (`libfaust-wasm-*.data`, 3 MB) are text, which they are, so that Cloudflare compresses them; Cloudflare compresses by content type and leaves `application/octet-stream` alone. `index.html` and everything else outside `/static/` keep Cloudflare's default `Cache-Control: public, max-age=0, must-revalidate`, so a browser asks each time.
- `worker.js` runs only when no file matches, and answers 404 with `Cache-Control: no-store`.

The 404 is what makes the year safe. For some seconds after a deploy an edge that does not have a new file yet is asked for it. If it answered with `index.html` and status 200 (`not_found_handling: single-page-application`), a browser that is told to keep `/static/*` for a year would keep the page under a script's address, and could not start again until its cache was cleared. This happened on 23 December 2026; the built files moved from `/assets` to `/static` then (`build.assetsDir` in `vite.config.ts`), so that no browser's kept copy is used again. Two things not to do: do not set `not_found_handling` to `single-page-application`, and do not make the 404 with `not_found_handling: 404-page` in place of the script. Cloudflare applies the `_headers` rules to that 404 as well, and a 404 kept for a year is the same trap; the rules are not applied to what `worker.js` answers.

Files that exist are served without running the script. The script runs, and counts as a Worker request, only for an address that is no file. After `wrangler deploy`, give it a minute before opening the site: a page that meets a missing file in that minute says so and offers Try again (the first script in `index.html`).

Build with the variables below in the environment, then deploy:

```sh
VITE_API_URL=https://synth-mcp.tsortanidis.app VITE_FIREBASE_PROJECT_ID=<your-project-id> ... npm run build
CLOUDFLARE_ACCOUNT_ID=<your-cloudflare-account-id> npx wrangler deploy
```

Node 22.18 or newer builds it (`package.json` `engines`). `custom_domain: true` makes the DNS record and the certificate by itself; the zone must be on the same Cloudflare account. For the first minute after the first deploy some requests answered 500; then it settled.

### Client build variables

Vite reads these when it builds, so they are set where `npm run build` runs, not on the server. None of them is a secret: all of them end up in the page. Keep them in a file outside the repository all the same, so that a build cannot go out with half of them.

| Variable | Production value | What it is for |
| --- | --- | --- |
| `VITE_API_URL` | `https://synth-mcp.tsortanidis.app` | Where the server is. Without it the page asks `http://localhost:8080`. |
| `VITE_FIREBASE_API_KEY` | the web app's `apiKey` | Anonymous sign-in. Without it the song maker says it is not set up; everything else works. |
| `VITE_FIREBASE_PROJECT_ID` | `<your-project-id>` | The project the server verifies ID tokens against (`GOOGLE_CLOUD_PROJECT`). |
| `VITE_FIREBASE_APP_ID` | the web app's `appId` | Needed by App Check. |
| `VITE_FIREBASE_AUTH_DOMAIN` | the web app's `authDomain` | Part of the web app's configuration; anonymous sign-in does not open it. |
| `VITE_FIREBASE_TENANT_ID` | the tenant's id | Visitors are signed in to this Identity Platform tenant (section 2). Unset means the project itself. It must match the server's `FIREBASE_TENANT_ID`. |
| `VITE_APPCHECK_SITE_KEY` | the reCAPTCHA site key registered for App Check | Without it no App Check token is sent, and a server with `APP_CHECK_ENFORCE=true` refuses the song maker. |
| `VITE_APPCHECK_PROVIDER` | unset, or `v3` | Unset means reCAPTCHA Enterprise; `v3` means reCAPTCHA v3. It must match how the site key was registered. |
| `VITE_FIREBASE_AUTH_EMULATOR` | unset | Development only (`make dev` sets it). Never set it in a production build: the page would sign in to an emulator. |
| `UMAMI_SRC` | the address of your Umami server's script, `https://…/script.js` | Counting visits (see "Visits"). Without it, or without the next one, the page has no tracker. Read by `vite.config.ts`, like the next two. |
| `UMAMI_ID` | the website id Umami gave the site | The same. |
| `UMAMI_DOMAINS` | `synth-studio.tsortanidis.app` | The hosts whose visits count. Unset means every host. |

The values of the three `VITE_FIREBASE_*` configuration entries are in the Firebase console under Project settings, Your apps, the web app's config (or `firebase apps:sdkconfig`). The reCAPTCHA site key's allowed domains must include `synth-studio.tsortanidis.app`.

### Visits

A build that has `UMAMI_SRC` and `UMAMI_ID` loads the Umami tracker: `vite.config.ts` writes the `<script>` tag where `index.html` has its `<!-- visits: … -->` comment. A build without them has no tracker, and `npm run dev` has none either. The live site's build has all three variables; a deploy that forgets them stops the counting without any error, so check that `dist/index.html` names the tracker before deploying. It counts visits without cookies, and these actions: `song-generated` (`kind`: new or edit), `song-recorded`, `download-wav`, `download-mp3`, `download-video`, `share-link-created` (`form`: short or self-contained), `shared-song-opened` (`form`), `mcp-song-opened`, `remix`, `mcp-address-copied`. Two attributes on the tag matter:

- `data-domains`, from `UMAMI_DOMAINS`: only the public site is counted, so tests and preview builds do not show up as visits. Change it if the site moves, or leave it unset to count every host.
- `data-exclude-hash="true"`: a self-contained link carries the whole song after the `#`; that part is never sent.

The page works the same when the tracker is blocked or does not load.

## 5. Domains

- `synth-studio.tsortanidis.app`: the Worker's custom domain, made by `wrangler deploy`.
- `synth-mcp.tsortanidis.app`: a Cloud Run domain mapping. The zone already has a wildcard `CNAME` to `ghs.googlehosted.com` that is not proxied, so no DNS record had to be made, and `XFF_HOPS` stays `1`:

  ```sh
  gcloud beta run domain-mappings create --service=synth-studio --domain=synth-mcp.tsortanidis.app \
    --region=europe-west1 --project=<your-project-id>
  ```

  Google then issues the certificate; until it has, the name does not answer over HTTPS. If the record ever goes through Cloudflare's proxy instead, set `XFF_HOPS=2` (see above).

`SITE_URL`, `PUBLIC_URL` and `ALLOWED_ORIGINS` above are written for these two names. A share link opened on the server's host (`https://synth-mcp.tsortanidis.app/s/{id}`) is redirected to the site.

## 6. Connecting an AI assistant to the MCP server

The address is `https://synth-mcp.tsortanidis.app/mcp` (streamable HTTP, no sign-in).

- Claude on the web or desktop: [claude.ai/customize/connectors](https://claude.ai/customize/connectors), Add, Add custom connector, paste the address, sign-in method No sign-in.
- Claude Code: `claude mcp add --transport http synth-studio https://synth-mcp.tsortanidis.app/mcp`
- Any other assistant that takes a remote MCP server: the README lists ChatGPT, Cursor, VS Code with Copilot, Gemini CLI and Codex CLI.

Then ask for a song. The assistant reads the guide (`get_song_guide`), writes the song, and answers with a link that opens it in the studio. The tools: `get_song_guide`, `create_song`, `edit_song`, `get_song`, `compile_instrument`, `create_instrument`.

## 7. Checking a deployment

```sh
S=https://synth-mcp.tsortanidis.app
curl $S/health                       # ok
curl $S/api/guide | head             # the song guide, as Markdown
curl $S/api/agent                    # {"configured":true,"open":true,"limit":5,"remaining":null,...}
curl -X POST $S/api/songs -H 'Content-Type: application/json' \
  -d "{\"song\": $(cat docs/examples/first-light.json)}"     # 201 {"id":"...","url":"https://synth-studio.tsortanidis.app/s/..."}
curl $S/api/songs/<the-id>             # {"id","song","kind":"song","by":"site"}
```

The studio's host, with a file name taken from `dist/static/`:

```sh
W=https://synth-studio.tsortanidis.app
curl -sI $W/ | grep -i cache-control                       # public, max-age=0, must-revalidate
curl -sI $W/static/<a-file> | grep -i cache-control         # public, max-age=31536000, immutable
curl -sI $W/static/no-such-file.js | grep -i -e HTTP -e cache-control   # 404, no-store
curl -s -o /dev/null -w '%{http_code}\n' $W/s/<the-id>      # 200: the page
curl -sI -H 'Accept-Encoding: br' $W/static/<the .data file> | grep -i content-encoding   # br
```

`GET /api/songs/{id}` answers `{"id", "song", "kind", "by", "parent"?}`: `by` is `site` for a song shared from the studio and `mcp` for one made through the MCP server.

### The song maker, once (`make agent-smoke`)

The tests never call the Claude API. To see one real song come out, run the server locally with the key and ask it for a tiny one:

```sh
ANTHROPIC_API_KEY=... make dev      # in one terminal
make agent-smoke                    # in another
```

It prints the song maker's progress lines and `OK: "<title>", N tracks`, or what went wrong. It costs a few cents, and at most `AGENT_MAX_COST_USD`. It proves the key, the model name and the request the server sends; it touches no production data.

Against a deployed server it needs a real sign-in and, once App Check is enforced, an App Check token, which only a browser can get: `SERVER_URL=https://synth-mcp.tsortanidis.app FIREBASE_API_KEY=<the web API key> APP_CHECK_TOKEN=<a token> make agent-smoke`. Simpler: make one song in the deployed studio.

## 8. What protects the bill

- A visitor gets `DAILY_GENERATIONS_PER_USER` songs per UTC day. One is taken when a request starts and given back if no song comes out.
- The song maker stops for everyone when the day's cost reaches `DAILY_SPEND_CAP_USD`. Each request sets `AGENT_MAX_COST_USD` aside when it starts and books its real cost when it ends, so the cap can be passed by at most (requests running at that moment) times `AGENT_MAX_COST_USD`.
- One request gets at most 8 model turns, and no new turn starts once its cost has reached `AGENT_MAX_COST_USD`.
- Visitors who are out of songs, or arrive after the cap, are pointed to the MCP server: their own AI assistant, their own subscription.
- The page asks `GET /api/agent` as it loads, and before it signs a visitor in. The answer is read from the day's books and nothing is booked: `open` is false when one more request would not fit under the cap (and for ten minutes at a time after a request met it), and `remaining` is the visitor's own count when the request carries their token. Only a browser that has asked for a song before sends one; a new visitor is not signed in to be told they have every song left, and nobody is signed in when it could not lead to a song. With no songs left, or with `open` false, the page puts "Use your own AI assistant" where the prompt box was.
- Sign-in is anonymous, so a new browser profile is a new visitor: the per-visitor limit slows abuse, App Check and the per-address limit of `RATE_AGENT_PER_HOUR` hold it back, and the daily cap is what finally bounds the cost.

## 9. What exists

Made for the studio, in December 2026. Nothing else in the project or on the Cloudflare account was changed.

| Where | What |
| --- | --- |
| Firestore | database `synth-studio` (`eur3`), its rules (release `cloud.firestore/synth-studio`), a TTL policy on `allowances.exp` |
| Identity Platform | a tenant with the display name `synth-studio` (`<your-tenant-id>`), anonymous sign-in only |
| Firebase | web app "Synth studio" (`<your-firebase-app-id>`), with App Check on reCAPTCHA Enterprise |
| reCAPTCHA Enterprise | key "Synth studio App Check", for `synth-studio.tsortanidis.app` |
| IAM | service account `synth-studio@<your-project-id>.iam.gserviceaccount.com`: `roles/datastore.user` on the database `synth-studio` only, `roles/secretmanager.secretAccessor` on the secret `<your-secret-name>` only |
| Cloud Run | service `synth-studio`, `europe-west1`, 0 to 3 instances; domain mapping `synth-mcp.tsortanidis.app` |
| Cloudflare | Worker `synth-studio` (static assets and `worker.js`), custom domain `synth-studio.tsortanidis.app` |

Two project-wide things were touched, both additive: the APIs `firebaseappcheck.googleapis.com` and `recaptchaenterprise.googleapis.com` were enabled, and the deploy from source used the project's existing Cloud Build setup (the Artifact Registry repository `cloud-run-source-deploy` and the bucket `run-sources-<your-project-id>-europe-west1`, where the images and source archives of the service now are).

To take it all down: delete the Worker, the domain mapping, the Cloud Run service, the service account and its two bindings, the reCAPTCHA key, the web app, the tenant and the database.
