// The CreateOS API is faked; the HTTP server is real.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createLauncher } from "../src/launcher.mjs";

const dir = mkdtempSync(join(tmpdir(), "launcher-"));
writeFileSync(join(dir, "demo.json"), JSON.stringify({ name: "demo", title: "<script>x</script> crash", pr: "javascript:alert(1)" }));
const servers = [];
after(() => { for (const s of servers) { s.closeAllConnections(); s.close(); } rmSync(dir, { recursive: true, force: true }); });

async function launch(options = {}, { running = [], openCopy } = {}) {
  const calls = { opened: 0, destroyed: 0, list: 0 };
  const client = { listSandboxes: async () => { calls.list++; return running; } };
  const server = createLauncher(client, {
    dir, maxOpen: 5, ...options,
    openCopy: openCopy ? (...a) => openCopy(calls, ...a) : async () => ({ url: `https://copy/${++calls.opened}`, sandbox: { id: "sb", destroy: async () => { calls.destroyed++; } } }),
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  servers.push(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  const click = (headers = {}, init = {}) => fetch(`${base}/b/demo/open`, { method: "POST", headers: { "X-Bottle-Launch": "1", ...headers }, ...init });
  return { base, click, calls };
}
const message = async (res) => (await res.json()).message;

test("viewing or previewing the link starts nothing", async () => {
  const { base, calls } = await launch();
  const page = await (await fetch(`${base}/b/demo`)).text();
  assert.ok(!page.includes("<script>x") && !page.includes("javascript:"));
  assert.equal((await fetch(`${base}/b/demo`, { method: "HEAD" })).status, 200);
  assert.equal((await fetch(`${base}/b/demo/open`)).status, 405);
  assert.equal((await fetch(`${base}/b/demo/open`, { method: "POST" })).status, 403);
  assert.deepEqual(calls, { opened: 0, destroyed: 0, list: 0 });
});

test("the page says how many runs a flaky test took", async () => {
  writeFileSync(join(dir, "flaky.json"), JSON.stringify({ name: "flaky", title: "t", runs: 37 }));
  const { base } = await launch();
  assert.match(await (await fetch(`${base}/b/flaky`)).text(), /run 37, after 36 that passed/);
  assert.doesNotMatch(await (await fetch(`${base}/b/demo`)).text(), /that passed|{{/);
});

test("unknown names and path tricks are not found", async () => {
  const { base } = await launch();
  for (const path of ["/b/nope", "/b/..%2fdemo", "/b/%2e%2e", "/", "/b/demo/other"]) assert.equal((await fetch(base + path)).status, 404, path);
});

test("the same link gives each click a different copy", async () => {
  const { click } = await launch();
  const a = await (await click()).json();
  const b = await (await click()).json();
  assert.notEqual(a.url, b.url);
});

test("says when the copy in use will be free", async () => {
  const running = [{ status: "running", data: { expires_at: new Date(Date.now() + 4.5 * 60_000).toISOString() } }, { status: "destroyed", data: {} }];
  const { click, calls } = await launch({ maxOpen: 1 }, { running });
  const res = await click();
  assert.equal(res.status, 503);
  assert.match(await message(res), /about 5 min/);
  assert.equal(calls.opened, 0);
});

test("two clicks at once cannot both take the last slot", async () => {
  const slow = async (calls) => { await new Promise((r) => setTimeout(r, 100)); return { url: `https://copy/${++calls.opened}`, sandbox: { id: "sb" } }; };
  const { click, calls } = await launch({ maxOpen: 1 }, { openCopy: slow });
  const statuses = (await Promise.all([click(), click()])).map((r) => r.status).sort();
  assert.deepEqual(statuses, [200, 503]);
  assert.equal(calls.opened, 1);
});

test("each visitor has a daily limit that resets", async () => {
  let time = Date.now();
  const { click } = await launch({ perVisitor: 2, ipHeader: "CF-Connecting-IP", now: () => time });
  const as = async (ip) => (await click({ "CF-Connecting-IP": ip })).status;
  assert.deepEqual([await as("a"), await as("a"), await as("a"), await as("b")], [200, 200, 429, 200]);
  time += 25 * 60 * 60_000;
  assert.equal(await as("a"), 200);
});

test("the overall daily limit counts finished copies and survives a restart", async () => {
  const made = (hours) => ({ status: "destroyed", data: { created_at: new Date(Date.now() - hours * 60 * 60_000).toISOString() } });
  const full = await launch({ perDay: 2 }, { running: [made(1), made(23)] });
  assert.equal((await full.click()).status, 429);
  assert.equal(full.calls.opened, 0);
  const free = await launch({ perDay: 2 }, { running: [made(1), made(25)] });
  assert.equal((await free.click()).status, 200);
});

test("forwarded addresses are ignored unless a header is configured", async () => {
  const { click } = await launch({ perVisitor: 1 });
  assert.equal((await click({ "CF-Connecting-IP": "a" })).status, 200);
  assert.equal((await click({ "CF-Connecting-IP": "b" })).status, 429);
});

test("errors stay private and do not block the next visitor", async () => {
  let first = true;
  const { click } = await launch({}, { openCopy: async () => { if (first) { first = false; throw new Error("secret detail"); } return { url: "https://copy/1", sandbox: { id: "sb" } }; } });
  const res = await click();
  assert.equal(res.status, 502);
  assert.ok(!(await message(res)).includes("secret"));
  assert.equal((await click()).status, 200);
});

test("a copy is destroyed if the visitor leaves while it starts", async () => {
  let destroyed;
  const gone = new Promise((done) => { destroyed = done; });
  const stop = new AbortController();
  const { click } = await launch({}, { openCopy: async () => { stop.abort(); await new Promise((r) => setTimeout(r, 100)); return { url: "x", sandbox: { id: "sb", destroy: async () => destroyed() } }; } });
  await assert.rejects(click({}, { signal: stop.signal }));
  await gone;
});
