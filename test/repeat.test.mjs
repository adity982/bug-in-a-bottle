// Runs the real rerun script around a real pdb session.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const python = process.env.PYTHON ?? "python";
const dir = mkdtempSync(join(tmpdir(), "repeat-"));
after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));

function repeat(name, script) {
  const count = join(dir, `${name}.runs`);
  writeFileSync(join(dir, `${name}.py`), script);
  const child = spawn(python, ["-u", "guest/repeat.py", count, python, "-u", join(dir, `${name}.py`), count], { stdio: ["pipe", "pipe", "inherit"] });
  const out = { text: "" };
  child.stdout.on("data", (d) => { out.text += d; });
  const ended = new Promise((done) => child.once("exit", done));
  return { child, out, ended, runs: () => readFileSync(count, "utf8") };
}

test("stops at the failing run with its memory still readable", { timeout: 30_000 }, async () => {
  const r = repeat("flaky", "import sys\nrun = int(open(sys.argv[1]).read())\nif run == 3:\n    breakpoint()\n    sys.exit(1)\n");
  while (!r.out.text.includes("(Pdb)")) await new Promise((done) => setTimeout(done, 50));
  assert.equal(r.runs(), "3");
  r.child.stdin.write("p run * 1009\n");
  while (!r.out.text.includes("3027")) await new Promise((done) => setTimeout(done, 50));
  r.child.stdin.end("continue\n");
  assert.equal(await r.ended, 1); // leaving the debugger must not start another run
  assert.equal(r.runs(), "3");
});

test("a failure without a debugger ends the loop", { timeout: 30_000 }, async () => {
  const r = repeat("broken", "raise SystemExit(5)\n");
  assert.equal(await r.ended, 5);
  assert.match(r.out.text, /Run 1 ended with exit code 5/);
});
