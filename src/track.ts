// Visits and a handful of actions are counted with Umami, on the studio's own
// server and without cookies. The tracker is the script in index.html's head;
// when it is blocked, slow or missing, nothing here is felt.

type Umami = { track(event: string, data?: Record<string, string | number>): void };

/**
 * Count one action. Names are short and stable, they are what the statistics
 * are read by: song-generated, song-recorded, download-wav, download-mp3,
 * download-video, share-link-created, shared-song-opened, mcp-song-opened.
 * Never anything about what a song holds.
 */
export function track(event: string, data?: Record<string, string | number>): void {
  const send = (): void => {
    try {
      (window as { umami?: Umami }).umami?.track(event, data);
    } catch {
      // Counting is never worth an error
    }
  };
  // The tracker is deferred and may arrive after the studio; by "load" it is here or it never will be
  if ("umami" in window || document.readyState === "complete") send();
  else addEventListener("load", send, { once: true });
}
