// Runs the real terminal server around a real pdb session.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

const python = process.env.PYTHON ?? "python";
const dir = mkdtempSync(join(tmpdir(), "bottle-"));
let server, base;
const get = (path, token = "first") => fetch(base + path, { headers: { "X-Bottle-Token": token } });
const send = (path, body, token = "first") => fetch(base + path, { method: "POST", body, headers: { "X-Bottle-Token": token } });

async function readUntil(text, since = 0) {
  let all = "";
  while (!all.includes(text)) {
    const res = await get(`/output?since=${since}`);
    since = Number(res.headers.get("X-Next"));
    all += await res.text();
    assert.equal(res.headers.get("X-Exited"), "0", all);
  }
  return since;
}

before(async () => {
  writeFileSync(join(dir, "token"), "first");
  writeFileSync(join(dir, "info.json"), JSON.stringify({ title: "Demo" }));
  writeFileSync(join(dir, "boom.py"), "secret = 41\nraise ValueError('boom')\n");
  server = spawn(python, ["guest/server.py", "--host", "127.0.0.1", "--port", "0", "--cwd", dir, "--web", "guest",
    "--token-file", join(dir, "token"), "--info", join(dir, "info.json"), "--", python, "-u", "-m", "pdb", "-c", "continue", "boom.py"],
    { stdio: ["ignore", "pipe", "inherit"] });
  const line = await new Promise((done, fail) => { server.stdout.once("data", (d) => done(String(d))); server.once("exit", () => fail(new Error("server exited"))); });
  base = `http://127.0.0.1:${line.match(/\d+/)[0]}`;
}, { timeout: 20_000 });

after(async () => {
  await send("/input", "import os; os._exit(0)\n", "second").catch(() => {});
  server.kill();
  await new Promise((done) => server.once("exit", done));
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

test("stops at the crash and answers questions about it", { timeout: 20_000 }, async () => {
  const at = await readUntil("(Pdb)");
  assert.equal((await send("/input", "p secret + 1\n")).status, 204);
  await readUntil("42", at);
});

test("rejects missing or wrong tokens and bad input", async () => {
  for (const token of ["", "nope"]) {
    assert.equal((await get("/state", token)).status, 403);
    assert.equal((await get("/output", token)).status, 403);
    assert.equal((await send("/input", "p 1\n", token)).status, 403);
  }
  assert.equal((await send("/input", "x".repeat(64 * 1024 + 1))).status, 413);
  assert.equal((await send("/resize", "[]")).status, 400);
  assert.equal((await get("/../server.py")).status, 404);
});

test("replacing the token locks out the old link", async () => {
  writeFileSync(join(dir, "token"), "second");
  assert.equal((await get("/state")).status, 403);
  assert.equal((await get("/state", "second")).status, 200);
});
