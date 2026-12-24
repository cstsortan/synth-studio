// Publishes firestore.rules to one named Firestore database, and to nothing
// else: the project's (default) database, whose rules belong to other apps,
// has the release "cloud.firestore", and this only ever writes
// "cloud.firestore/<database>".
//
//   node scripts/rules.mjs <your-project-id> synth-studio
//
// Uses the gcloud account that is signed in.

import { execFileSync } from "node:child_process";
import fs from "node:fs";

const [project, database] = process.argv.slice(2);
if (!project || !database || database === "(default)" || !/^[a-z][a-z0-9-]{2,61}[a-z0-9]$/.test(database)) {
  console.error("usage: node scripts/rules.mjs <project> <named database>");
  process.exit(1);
}
const token = execFileSync("gcloud", ["auth", "print-access-token"], { encoding: "utf8" }).trim();
const api = `https://firebaserules.googleapis.com/v1/projects/${project}`;
async function call(method, path, body) {
  const response = await fetch(api + path, {
    method,
    headers: { Authorization: `Bearer ${token}`, "x-goog-user-project": project, "Content-Type": "application/json" },
    body: body && JSON.stringify(body),
  });
  const json = await response.json();
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${JSON.stringify(json.error ?? json)}`);
  return json;
}

const content = fs.readFileSync(new URL("../firestore.rules", import.meta.url), "utf8");
const ruleset = await call("POST", "/rulesets", { source: { files: [{ name: "firestore.rules", content }] } });
const name = `projects/${project}/releases/cloud.firestore/${database}`;
const exists = await fetch(`${api}/releases/cloud.firestore/${database}`, { headers: { Authorization: `Bearer ${token}`, "x-goog-user-project": project } });
const release = exists.ok
  ? await call("PATCH", `/releases/cloud.firestore/${database}`, { release: { name, rulesetName: ruleset.name }, updateMask: "rulesetName" })
  : await call("POST", "/releases", { name, rulesetName: ruleset.name });
console.log(`${release.name}\n  now uses ${release.rulesetName} (${exists.ok ? "updated" : "created"})`);
