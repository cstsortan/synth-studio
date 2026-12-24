import { cpSync, mkdirSync } from "node:fs";
import { defineConfig, loadEnv } from "vite";

// The built site hands out other people's work, so it carries their notices and licence texts:
// /licenses/notices.txt is linked from the page. See THIRD_PARTY_NOTICES.md.
const LICENCES: [from: string, to: string][] = [
  ["THIRD_PARTY_NOTICES.md", "notices.txt"],
  ["LICENSE", "synth-studio-MIT.txt"],
  ["node_modules/@grame/faustwasm/COPYING.txt", "LGPL-2.1.txt"],
  ["node_modules/mediabunny/LICENSE", "MPL-2.0.txt"],
  ["node_modules/typescript/LICENSE", "Apache-2.0.txt"],
  ["node_modules/@fontsource-variable/anybody/LICENSE", "OFL-1.1-Anybody.txt"],
  ["node_modules/@fontsource/commit-mono/LICENSE", "OFL-1.1-Commit-Mono.txt"],
  ["node_modules/codemirror/LICENSE", "MIT-CodeMirror.txt"],
  ["node_modules/wasm-media-encoders/LICENSE", "MIT-wasm-media-encoders.txt"],
];

// Visits are counted by the site owner's own Umami server. Which server and which website is the
// build's business (UMAMI_SRC, UMAMI_ID, and UMAMI_DOMAINS for the hosts that count):
// a build without them has no tracker at all. Not VITE_ names: those are copied into the scripts.
const visits = (env: Record<string, string>): string =>
  env.UMAMI_SRC && env.UMAMI_ID
    ? `<!-- Visits are counted with Umami: no cookies, the studio's own server, and only on the public address. The page works the same when this is blocked. -->
    <script defer src="${env.UMAMI_SRC}" data-website-id="${env.UMAMI_ID}"${env.UMAMI_DOMAINS ? ` data-domains="${env.UMAMI_DOMAINS}"` : ""} data-exclude-hash="true"></script>`
    : "";

export default defineConfig(({ mode }) => ({
  server: { port: 5173, strictPort: false },
  // The built files are under /static, not Vite's /assets: for a while browsers were told to keep
  // whatever /assets answered for a year, and what it answered for a file an edge did not have
  // yet, just after a deploy, was index.html. A new folder is a new address for every file.
  build: { target: "es2022", chunkSizeWarningLimit: 1200, assetsDir: "static" },
  worker: { format: "es" },
  plugins: [
    { name: "visits", transformIndexHtml: (html) => html.replace(/<!-- visits:[^>]*-->/, visits(loadEnv(mode, process.cwd(), "UMAMI_"))) },
    {
      name: "licences",
      apply: "build",
      closeBundle() {
        mkdirSync("dist/licenses", { recursive: true });
        for (const [from, to] of LICENCES) cpSync(from, `dist/licenses/${to}`);
      },
    },
  ],
}));
