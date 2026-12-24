// Nothing in Firestore can be read or written from a browser: songs are
// served by the server, and the allowances and the spend are its own books.
// This runs against the Firestore emulator (`make test` starts it) and never
// touches a real project.

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { assertFails, initializeTestEnvironment } from "@firebase/rules-unit-testing";
import type { RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { deleteApp, initializeApp, setLogLevel } from "firebase/app";
import type { FirebaseApp } from "firebase/app";
import { collection, connectFirestoreEmulator, deleteDoc, doc, getDoc, getDocs, initializeFirestore, setDoc } from "firebase/firestore";
import type { Firestore } from "firebase/firestore";

const PROJECT = "demo-synth-studio";
const DATABASE = "synth-studio"; // the named database the server uses; firebase.json wires the rules to it
const emulator = process.env.FIRESTORE_EMULATOR_HOST ?? "";
const [host, port] = emulator.split(":");
const skip = emulator ? false : "FIRESTORE_EMULATOR_HOST is not set: run this with `make test`, which starts the emulator";

// One document of each kind the server keeps, and one nobody planned for.
const paths = ["songs/seeded", "allowances/alice_20260101", "spend/20260101", "spend/20260101/shards/0", "anything/else"];

// Every refusal is logged as a warning by the SDK; a hundred of them are what this test is for.
setLogLevel("silent");

const apps: FirebaseApp[] = [];
let env: RulesTestEnvironment | undefined;
after(async () => {
  await Promise.all(apps.map((app) => deleteApp(app)));
  await env?.cleanup();
});

// A browser's view of the named database: signed in as uid, or not at all.
function browser(uid?: string): Firestore {
  const app = initializeApp({ projectId: PROJECT }, `browser-${apps.length}`);
  apps.push(app);
  const db = initializeFirestore(app, {}, DATABASE);
  connectFirestoreEmulator(db, host, Number(port), uid ? { mockUserToken: { sub: uid } } : {});
  return db;
}

async function everythingIsRefused(db: Firestore, who: string): Promise<void> {
  for (const path of paths) {
    await assertFails(getDoc(doc(db, path))).catch((err) => assert.fail(`${who} could read ${path}: ${err.message}`));
    await assertFails(setDoc(doc(db, path), { n: 0 })).catch((err) => assert.fail(`${who} could write ${path}: ${err.message}`));
    await assertFails(deleteDoc(doc(db, path))).catch((err) => assert.fail(`${who} could delete ${path}: ${err.message}`));
  }
  for (const name of ["songs", "allowances", "spend", "spend/20260101/shards"]) {
    await assertFails(getDocs(collection(db, name))).catch((err) => assert.fail(`${who} could list ${name}: ${err.message}`));
  }
}

// The server's way in ("Bearer owner" is how the emulator spells it) is not
// held by the rules. The documents it writes here are really there, so the
// refusals below are the rules at work and not just empty collections.
async function asTheServer(path: string, method: string, body?: object): Promise<Response> {
  return fetch(`http://${emulator}/v1/projects/${PROJECT}/databases/${DATABASE}/documents/${path}`, {
    method,
    headers: { Authorization: "Bearer owner", "Content-Type": "application/json" },
    body: body && JSON.stringify(body),
  });
}

test("the named database, as the emulator was started: a browser can do nothing", { skip }, async () => {
  for (const path of paths) {
    const wrote = await asTheServer(path, "PATCH", { fields: { n: { integerValue: "1" } } });
    assert.equal(wrote.status, 200, `the server could not write ${path}: ${await wrote.text()}`);
  }
  await everythingIsRefused(browser(), "a visitor who is not signed in");
  await everythingIsRefused(browser("alice"), "a signed-in visitor");

  // Still there, untouched
  for (const path of paths) {
    const read = await asTheServer(path, "GET");
    assert.equal(read.status, 200);
    assert.equal((await read.json()).fields.n.integerValue, "1", `${path} was changed`);
  }
});

test("firestore.rules itself, loaded by the rules testing library: a browser can do nothing", { skip }, async () => {
  env = await initializeTestEnvironment({
    projectId: PROJECT,
    firestore: { rules: readFileSync(new URL("../../firestore.rules", import.meta.url), "utf8"), host, port: Number(port) },
  });
  // The library's contexts speak the older (compat) API
  for (const [who, db] of [
    ["a visitor who is not signed in", env.unauthenticatedContext().firestore()],
    ["a signed-in visitor", env.authenticatedContext("alice").firestore()],
  ] as const) {
    for (const path of paths) {
      await assertFails(db.doc(path).get()).catch((err) => assert.fail(`${who} could read ${path}: ${err.message}`));
      await assertFails(db.doc(path).set({ n: 0 })).catch((err) => assert.fail(`${who} could write ${path}: ${err.message}`));
      await assertFails(db.doc(path).delete()).catch((err) => assert.fail(`${who} could delete ${path}: ${err.message}`));
    }
    await assertFails(db.collection("songs").get()).catch((err) => assert.fail(`${who} could list songs: ${err.message}`));
  }
  // And the named database is still shut after the library replaced the project's rules
  await everythingIsRefused(browser("bob"), "a signed-in visitor, afterwards");
});
