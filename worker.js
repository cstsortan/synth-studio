// The studio on Cloudflare is static files (dist/), and Cloudflare serves a file
// that exists without running this. This runs only for an address that is no file.
//
// Such an address is said to be missing, and the answer is never kept. It must not
// be answered with the page: for a while after a deploy an edge may not have a new
// file yet, and a browser that keeps "the page" under a script's address (the files
// under /static/ are kept for a year, see public/_headers) cannot start again.
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    // A share link is answered with the page by public/_redirects before this runs; this is the same answer, should that rule ever not apply
    if (/^\/s\/[A-Za-z0-9]+\/?$/.test(url.pathname)) return env.ASSETS.fetch(new Request(new URL("/", url), request));
    return new Response("Not found\n", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
  },
};
