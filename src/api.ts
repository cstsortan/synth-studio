// Talking to the studio's server: short links for songs, and the song maker.
// Everything else in the studio works without it.

import type { Song } from "./song/format.ts";

const env = import.meta.env;
const API: string = (env.VITE_API_URL ?? "http://localhost:8080").replace(/\/+$/, "");
/** Where the Firebase Auth emulator is, when there is one: always in development, never in a build unless it says so */
const EMULATOR: string = env.VITE_FIREBASE_AUTH_EMULATOR ?? (env.DEV ? "http://localhost:9099" : "");
const FIREBASE_KEY: string = env.VITE_FIREBASE_API_KEY ?? (EMULATOR ? "demo-key" : "");

/** The address to give one's own AI assistant, until the server says otherwise */
export const MCP_URL = `${API}/mcp`;

export class ServerError extends Error {
  /** not_configured, unauthenticated, app_check, limit_user, limit_global, rate_limited, invalid_request, failed, refused, offline */
  readonly code: string;
  readonly mcp: string;
  constructor(code: string, message: string, mcp = MCP_URL) {
    super(message);
    this.name = "ServerError";
    this.code = code;
    this.mcp = mcp;
  }
}

const OFFLINE = "The studio's server cannot be reached. Everything else here still works.";

async function call(path: string, init?: RequestInit): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(API + path, init);
  } catch (err) {
    if ((err as Error).name === "AbortError") throw err;
    throw new ServerError("offline", OFFLINE);
  }
  if (response.ok) return response;
  const body = await response.json().catch(() => null);
  const error = body?.error;
  throw new ServerError(
    typeof error?.code === "string" ? error.code : "failed",
    typeof error?.message === "string" ? error.message : `The server answered ${response.status}.`,
    typeof error?.mcp_url === "string" ? error.mcp_url : MCP_URL,
  );
}

// --- short links -----------------------------------------------------------------

/** Store a song and get the short link that opens it. */
export async function saveSong(song: Song): Promise<{ id: string; url: string }> {
  const response = await call("/api/songs", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ song }) });
  return response.json();
}

/** The song behind a short link, not yet checked (pass it to validate()), and where it was made: "site" in the studio, "mcp" by someone's own AI assistant. */
export async function loadSong(id: string): Promise<{ song: unknown; by: string }> {
  if (!/^[A-Za-z0-9]{6,32}$/.test(id)) throw new ServerError("invalid_request", "This link does not hold a song.");
  // Not waited for without end: after twelve seconds the server counts as out of reach, and the studio opens without the song
  const response = await call(`/api/songs/${id}`, { signal: AbortSignal.timeout(12_000) }).catch((err) => {
    throw err instanceof ServerError ? err : new ServerError("offline", OFFLINE);
  });
  const body = await response.json();
  return { song: body.song, by: typeof body.by === "string" ? body.by : "" };
}

// --- who is asking -----------------------------------------------------------------

// A visitor is an anonymous Firebase user: enough to count their songs for the
// day, nothing that says who they are. Firebase is only fetched for a visitor
// who has asked for a song, now or on an earlier visit.
let tokens: Promise<{ id: () => Promise<string>; check: () => Promise<string> }> | null = null;

function identity(): NonNullable<typeof tokens> {
  tokens ??= (async () => {
    if (!FIREBASE_KEY) throw new ServerError("not_configured", "The song maker is not set up on this site.");
    const [{ initializeApp }, { connectAuthEmulator, getAuth, signInAnonymously }] = await Promise.all([import("firebase/app"), import("firebase/auth")]);
    const app = initializeApp({
      apiKey: FIREBASE_KEY,
      projectId: env.VITE_FIREBASE_PROJECT_ID ?? "demo-synth-studio",
      appId: env.VITE_FIREBASE_APP_ID,
      authDomain: env.VITE_FIREBASE_AUTH_DOMAIN,
    });
    const auth = getAuth(app);
    // Where the project is shared with other apps, the studio's visitors are kept in a tenant of their own
    if (env.VITE_FIREBASE_TENANT_ID) auth.tenantId = env.VITE_FIREBASE_TENANT_ID;
    if (EMULATOR) connectAuthEmulator(auth, EMULATOR, { disableWarnings: true });
    const user = auth.currentUser ?? (await signInAnonymously(auth)).user;

    // App Check says the request comes from this site and not from a script. It is set up when a song is
    // asked for and not before: reading what is left of the day needs no such proof, and must not cost one
    const siteKey: string | undefined = env.VITE_APPCHECK_SITE_KEY;
    let proof: Promise<() => Promise<string>> | null = null;
    const check = (): Promise<string> => {
      if (!siteKey) return Promise.resolve("");
      proof ??= import("firebase/app-check").then(({ ReCaptchaEnterpriseProvider, ReCaptchaV3Provider, getToken, initializeAppCheck }) => {
        const provider = env.VITE_APPCHECK_PROVIDER === "v3" ? new ReCaptchaV3Provider(siteKey) : new ReCaptchaEnterpriseProvider(siteKey);
        const appCheck = initializeAppCheck(app, { provider, isTokenAutoRefreshEnabled: true });
        return async () => (await getToken(appCheck)).token;
      });
      proof.catch(() => {
        proof = null;
      });
      return proof.then((token) => token());
    };
    return { id: () => user.getIdToken(), check };
  })();
  // A failure is not kept: the next try starts again
  tokens.catch(() => {
    tokens = null;
  });
  return tokens;
}

/** Who is asking and, unless `proven` is false, the proof that the request comes from this site. */
async function headers(proven = true): Promise<Record<string, string>> {
  let who: Awaited<NonNullable<typeof tokens>>;
  try {
    who = await identity();
  } catch (err) {
    if (err instanceof ServerError) throw err;
    throw new ServerError("offline", EMULATOR ? "The sign-in emulator cannot be reached. Start everything with `make dev`." : OFFLINE);
  }
  const [id, check] = await Promise.all([who.id(), proven ? who.check().catch(() => "") : ""]);
  return { Authorization: `Bearer ${id}`, ...(check ? { "X-Firebase-AppCheck": check } : {}) };
}

// --- the song maker ------------------------------------------------------------------

export interface Allowance {
  /** Whether the studio's server answered at all */
  reachable: boolean;
  /** Whether the server has a key to make songs with */
  configured: boolean;
  /** False once the day's budget for everyone is spent */
  open: boolean;
  limit: number;
  /** Songs left today, or null when it is not known yet */
  remaining: number | null;
  mcp: string;
}

/** Whether this browser has asked for a song before: Firebase keeps its visitor in a database of this name. Null where a browser cannot say. */
async function returning(): Promise<boolean | null> {
  try {
    return (await indexedDB.databases()).some((db) => db.name === "firebaseLocalStorageDb");
  } catch {
    return null;
  }
}

/** What the song maker can do for this visitor today. It only reads: no song is spent, and nobody is asked anything. Never throws. */
export async function allowance(): Promise<Allowance> {
  try {
    // Signing in fetches Firebase, so only a visitor who has asked for a song before is signed in to be
    // counted. Anyone else has the whole day's songs: there is nothing to look up
    const known = tokens ? true : await returning();
    const auth = known ? await headers(false).catch(() => ({})) : {};
    const body = await (await call("/api/agent", { headers: auth })).json();
    const limit = Number(body.limit) || 0;
    return { reachable: true, configured: body.configured === true, open: body.open !== false, limit, remaining: typeof body.remaining === "number" ? body.remaining : known === false ? limit : null, mcp: body.mcp_url || MCP_URL };
  } catch {
    return { reachable: false, configured: false, open: false, limit: 0, remaining: null, mcp: MCP_URL };
  }
}

export interface Turn {
  role: "user" | "assistant";
  text: string;
}

export interface Answer {
  /** The new song, not yet checked; null when the maker only had something to say */
  song: unknown | null;
  reply: string;
  remaining: number;
  limit: number;
}

/**
 * Ask the song maker for a song, or for a change to the one given. `said`
 * is called with each line of progress. Throws a ServerError that says why
 * when there is no song to be had.
 */
export async function ask(prompt: string, song: Song | null, history: Turn[], said: (text: string) => void, signal: AbortSignal): Promise<Answer> {
  const response = await call("/api/agent", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(await headers()) },
    // The server takes at most twelve earlier messages, of at most 2,000 characters each
    body: JSON.stringify({ prompt, ...(song ? { song } : {}), history: history.slice(-12).map((turn) => ({ role: turn.role, text: turn.text.slice(0, 2000) })) }),
    signal,
  });
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  let answer: Answer | null = null;
  const line = (text: string): void => {
    if (!text.trim()) return;
    const event = JSON.parse(text);
    if (event.type === "status") said(String(event.text));
    else if (event.type === "done") answer = { song: event.song ?? null, reply: String(event.reply ?? ""), remaining: Number(event.remaining), limit: Number(event.limit) };
    else if (event.type === "error") throw new ServerError(String(event.code ?? "failed"), String(event.message ?? "The song could not be made."), event.mcp_url || MCP_URL);
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += value;
    const lines = buffer.split("\n");
    buffer = lines.pop()!;
    for (const text of lines) line(text);
  }
  line(buffer);
  if (!answer) throw new ServerError("failed", "The song maker stopped before it finished. Nothing was counted; ask again.");
  return answer;
}
