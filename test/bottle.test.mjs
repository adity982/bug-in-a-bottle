// The CreateOS API is faked here: this checks our steps and cleanup, not theirs.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { checkRecipe, freeze, open } from "../src/bottle.mjs";

const recipe = JSON.parse(readFileSync(new URL("../recipes/markitdown-2486.json", import.meta.url)));

function fake({ tails = [], runs = "1", exited = false, failOn, snapshot = "ready", nonce = "n1" } = {}) {
  const events = [];
  const requests = [];
  const uploads = {};
  const client = {
    snapshots: { get: async () => ({ id: "snap_1", status: snapshot, size_bytes: 1 }) },
    getSandbox: async () => ({ data: { region: "eu" } }),
    async createSandbox(request) {
      requests.push(request);
      events.push("create");
      return {
        id: "sb-1",
        data: {}, // the real create response leaves out the region
        files: { upload: async (path, data) => { uploads[path] = data; } },
        processes: { create: async () => events.push("debug") },
        previewUrl: () => "https://sb-1-7681.example/",
        createSnapshot: async ({ type }) => { events.push(`snapshot:${type}`); return { id: "snap_1", status: "creating" }; },
        destroy: async () => events.push("destroy"),
        waitUntilDestroyed: async () => {},
        async runCommand(cmd, args) {
          if (failOn && [cmd, ...args].join(" ").includes(failOn)) return { result: { exit_code: 1, stdout: "", stderr: "nope" } };
          const path = args.at(-1);
          const stdout = path === "/state" ? JSON.stringify({ nonce, debuggerPid: 7, exited }) : path === "/output" ? "boom\n(Pdb) "
            : path === "/tail" ? (tails.length > 1 ? tails.shift() : tails[0]) : path === "/opt/bottle/runs" ? (typeof runs === "function" ? runs() : runs) : "";
          return { result: { exit_code: 0, stdout, stderr: "" } };
        },
      };
    },
  };
  return { client, events, requests, uploads };
}

test("freeze captures memory only after the crash, then frees the slot", async () => {
  const f = fake();
  const bottle = await freeze(f.client, recipe, { step: 1 });
  assert.deepEqual(f.events, ["create", "debug", "snapshot:full", "destroy"]);
  assert.equal(bottle.snapshotId, "snap_1");
  await open(f.client, { ...bottle, nonce: "n1", debuggerPid: 7 });
  assert.equal(f.requests.at(-1).region, "eu"); // restored where it was frozen
});

test("freeze destroys the sandbox when a step fails", async () => {
  for (const options of [{ failOn: "pip install" }, { snapshot: "failed" }]) {
    const f = fake(options);
    await assert.rejects(freeze(f.client, recipe, { step: 1 }));
    assert.equal(f.events.at(-1), "destroy");
  }
});

const flaky = { ...recipe, repeat: { minutes: 1 } };
const CLEAR = "\x1b[2J\x1b[3J\x1b[H";

test("a flaky test is frozen on the run that fails, not one that only prints the prompt", async () => {
  let looks = 0;
  const f = fake({
    tails: [`${CLEAR}Run 1\n(Pdb) `, `${CLEAR}Run 1\n(Pdb) ${CLEAR}Run 2\n`, `${CLEAR}Run 3\nboom\n(Pdb) `],
    runs: () => (looks++ === 0 ? "1" : "3"),
  });
  const bottle = await freeze(f.client, flaky, { step: 1 });
  assert.equal(bottle.runs, 3);
  assert.equal(looks, 3); // once for the false alarm, twice to be sure
  assert.deepEqual(f.events, ["create", "debug", "snapshot:full", "destroy"]);
});

test("a repeated test that ends without a debugger is not frozen", async () => {
  const f = fake({ tails: ["no tests ran"], exited: true });
  await assert.rejects(freeze(f.client, flaky, { step: 1 }), /without opening its debugger[^]*no tests ran/);
  assert.deepEqual(f.events, ["create", "debug", "destroy"]);
});

test("a repeated test that never fails gives up and frees the slot", async (t) => {
  const f = fake({ tails: ["Run 9\n"], runs: "9" });
  t.mock.timers.enable({ apis: ["Date"] });
  const done = freeze(f.client, flaky, { step: 1 });
  const clock = setInterval(() => t.mock.timers.tick(10_000), 5);
  await assert.rejects(done, /never failed: 8 runs passed in 1 min/).finally(() => clearInterval(clock));
  assert.equal(f.events.at(-1), "destroy");
});

test("open blocks outbound traffic and gives each copy its own token", async () => {
  const bottle = { name: "x", snapshotId: "snap_1", nonce: "n1", debuggerPid: 7 };
  const f = fake();
  const a = await open(f.client, bottle);
  const b = await open(f.client, bottle);
  assert.deepEqual(f.requests[0].egress, ["@off"]);
  assert.equal(f.requests[0].rootfs, undefined);
  assert.notEqual(a.url, b.url);
  assert.equal(b.url, `https://sb-1-7681.example/#${f.uploads["/opt/bottle/token"]}`);
});

test("open refuses a machine whose memory was lost", async () => {
  const f = fake({ nonce: "different" });
  await assert.rejects(open(f.client, { name: "x", snapshotId: "s", nonce: "n1", debuggerPid: 7 }), /frozen debugger/);
  assert.equal(f.events.at(-1), "destroy");
});

test("recipes with credentials or loose commits are rejected", () => {
  assert.throws(() => checkRecipe({ ...recipe, repo: "https://user:pw@github.com/a/b" }), /repo/);
  assert.throws(() => checkRecipe({ ...recipe, commit: "main" }), /commit/);
  for (const repeat of [null, {}, { minutes: 0 }, { minutes: 61 }, { minutes: "5" }]) assert.throws(() => checkRecipe({ ...recipe, repeat }), /repeat/);
});
