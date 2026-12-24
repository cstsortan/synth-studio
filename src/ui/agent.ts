// The prompt box: ask for a song, or for a change to the one on the page.

import { track } from "../track.ts";
import { ServerError, allowance, ask } from "../api.ts";
import type { Turn } from "../api.ts";
import { SongError, validate } from "../song/format.ts";
import type { Song } from "../song/format.ts";

export interface AgentHooks {
  /** The song to change, or null to start from nothing */
  song(): Song | null;
  /** A song came back: make it the song on the page */
  accept(song: Song): void;
  /** Show how to connect one's own AI assistant */
  ownAI(address: string): void;
}

export interface Agent {
  /** A new song was started: what was said about the old one no longer applies */
  reset(): void;
  /** The label follows whether there is a song to change */
  relabel(): void;
  /** Show how to connect one's own AI assistant */
  own(): void;
}

// What each refusal means for the person asking. Every one of them leaves the door to their own assistant open.
const KIND: Record<string, string> = {
  not_configured: "The song maker is not configured here yet. Your own AI assistant can make songs in this studio instead.",
  limit_user: "Today's songs on us are used up. They come back tomorrow, and your own AI assistant can make as many as you like meanwhile.",
  limit_global: "The studio has made all the songs it can afford today. It opens again tomorrow; your own AI assistant can carry on meanwhile.",
  rate_limited: "Too many requests at once. Wait a moment, then ask again.",
};
/** No more songs today, for this visitor or for everyone: the prompt box goes, and the way to one's own assistant takes its place */
const CLOSES = new Set(["limit_user", "limit_global"]);

export function createAgent(hooks: AgentHooks): Agent {
  const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
  const form = $<HTMLFormElement>("ask");
  const text = $<HTMLTextAreaElement>("ask-text");
  const go = $<HTMLButtonElement>("ask-go");
  const thread = $("thread");
  const note = $("ask-note");
  const label = form.querySelector<HTMLElement>(".ask-label")!;
  const row = form.querySelector<HTMLElement>(".ask-row")!;
  const closed = $("ask-closed");

  let history: Turn[] = [];
  let busy: AbortController | null = null;
  let mcp = "";

  /** Whether the line under the box has said anything yet about today */
  let told = false;

  function ownLink(words: string): HTMLButtonElement {
    const link = document.createElement("button");
    link.type = "button";
    link.className = "link";
    link.textContent = words;
    link.addEventListener("click", () => hooks.ownAI(mcp));
    return link;
  }

  /**
   * The line under the prompt box. It ends with the way to one's own assistant: joined to a count
   * ("3 of 5 songs left today, or use your own AI."), or after any other words. Only while the song
   * maker works, or when the server cannot be reached, does it stand without ("none").
   */
  function say(message: string, own: "joined" | "after" | "none" = "after"): void {
    told = message !== "";
    if (own === "joined") note.replaceChildren(`${message}, or `, ownLink("use your own AI"), ".");
    else if (own === "after") note.replaceChildren(message, message ? " " : "", ownLink("Use your own AI"));
    else note.replaceChildren(message);
  }

  function add(role: Turn["role"], words: string): void {
    const item = document.createElement("li");
    item.className = `said said-${role}`;
    item.textContent = words;
    thread.append(item);
    while (thread.children.length > 12) thread.firstElementChild!.remove();
    // The newest words from their first line: a long answer starts with what was made
    thread.scrollTop = item.offsetTop - thread.offsetTop;
  }

  function close(code: string): void {
    row.hidden = true;
    closed.hidden = false;
    $("ask-closed-text").textContent = KIND[code];
    say("", "none");
    relabel();
  }
  $("ask-own").addEventListener("click", () => hooks.ownAI(mcp));

  /** How many of the day's songs are left, in words */
  const left = (remaining: number, limit: number): string => `${remaining} of ${limit} ${limit === 1 ? "song" : "songs"} left today`;

  function relabel(): void {
    const changing = hooks.song() !== null;
    label.textContent = row.hidden ? "No more songs on us today" : changing ? "Ask for a change, or for a new song" : "Ask for a song";
    // On a phone the box grows to hold its example, so the example is a short one
    const more = matchMedia("(max-width: 620px)").matches ? "make the drums busier, add a bassline" : "make the drums busier, add a bassline, give the lead a glassy underwater sound";
    text.placeholder = changing && history.length ? more : "a slow lo-fi beat with rain and a sad piano";
  }

  async function send(): Promise<void> {
    const prompt = text.value.trim();
    if (!prompt) return text.focus();
    busy = new AbortController();
    go.textContent = "Stop";
    form.dataset.busy = "true";
    add("user", prompt);
    say("Listening", "none");
    try {
      // Asked first, without saying who is asking: nobody is signed in only to be told no
      const today = await allowance();
      if (today.reachable && !today.configured) throw new ServerError("not_configured", KIND.not_configured, today.mcp);
      if (today.reachable && !today.open) throw new ServerError("limit_global", KIND.limit_global, today.mcp);
      const answer = await ask(prompt, hooks.song(), history, (line) => say(line, "none"), busy.signal);
      history.push({ role: "user", text: prompt }, { role: "assistant", text: answer.reply });
      if (answer.song !== null) {
        const changed = hooks.song() !== null;
        hooks.accept(validate(answer.song));
        track("song-generated", { kind: changed ? "edit" : "new" });
      }
      text.value = "";
      if (answer.reply) add("assistant", answer.reply);
      if (answer.remaining === 0) close("limit_user");
      else if (Number.isFinite(answer.remaining) && Number.isFinite(answer.limit)) say(left(answer.remaining, answer.limit), "joined");
      else say("");
    } catch (err) {
      thread.lastElementChild?.remove();
      if ((err as Error).name === "AbortError") say("Stopped. Nothing changed.");
      else if (err instanceof ServerError) {
        mcp = err.mcp;
        if (CLOSES.has(err.code)) close(err.code);
        else say(KIND[err.code] ?? err.message);
      } else if (err instanceof SongError) say(`The song that came back could not be played: ${err.problems[0]}`);
      else say("The song maker stopped before it finished. Ask again.");
    } finally {
      busy = null;
      go.textContent = "Make it";
      delete form.dataset.busy;
      relabel();
    }
  }

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    if (busy) busy.abort();
    else void send();
  });
  // Enter sends; Shift and Enter makes a new line
  text.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      if (!busy) void send();
    }
  });

  // What today allows, asked once the page has settled: it must not hold up the first sound.
  // It only reads: no song is spent, and a visitor who has never asked for one is not signed in for it
  setTimeout(async () => {
    const today = await allowance();
    mcp = today.mcp;
    if (busy || told || row.hidden) return;
    if (!today.reachable) say("The studio's server cannot be reached, so songs cannot be asked for right now. Playing, recording and downloading work without it.", "none");
    else if (!today.configured) say(KIND.not_configured);
    else if (!today.open) close("limit_global");
    else if (today.remaining === 0) close("limit_user");
    else if (today.remaining !== null && today.limit) say(left(today.remaining, today.limit), "joined");
    else if (today.limit) say(`${today.limit} songs a day are on us`, "joined");
  }, 1200);

  // The way to one's own assistant is there from the start, before anything is known about today
  say("");
  relabel();
  return {
    reset() {
      history = [];
      thread.replaceChildren();
      relabel();
    },
    relabel,
    own: () => hooks.ownAI(mcp),
  };
}
