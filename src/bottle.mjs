import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DIR = "/opt/bottle";
const REPO = `${DIR}/repo`;
const PYTHON = `${DIR}/venv/bin/python`;
export const PORT = 7681;
const NEW_RUN = "\x1b[2J\x1b[3J\x1b[H"; // printed by guest/repeat.py before each run

const pause = (ms) => new Promise((done) => setTimeout(done, ms));

export function checkRecipe(recipe) {
  const text = (v) => typeof v === "string" && v.length > 0;
  const list = (v) => Array.isArray(v) && v.length > 0 && v.every(text);
  const sha = (v) => /^[0-9a-f]{40}$/.test(v ?? "");
  const problems = [];
  if (!/^[a-z0-9][a-z0-9-]{0,60}$/.test(recipe.name ?? "")) problems.push("name: lowercase letters, digits and hyphens");
  if (!text(recipe.title)) problems.push("title: required");
  if (!/^https:\/\/[^@\s]+$/.test(recipe.repo ?? "")) problems.push("repo: a public https URL without credentials");
  if (!sha(recipe.commit)) problems.push("commit: a full 40-character commit id");
  if (recipe.testsFrom && !(sha(recipe.testsFrom.commit) && list(recipe.testsFrom.paths))) problems.push("testsFrom: needs a full commit id and paths");
  if (!list(recipe.install)) problems.push("install: a list of pip arguments");
  if (!list(recipe.command)) problems.push("command: a list of python arguments");
  if (!text(recipe.prompt)) problems.push("prompt: the text the debugger prints when it stops");
  if (recipe.repeat !== undefined) {
    const { minutes } = recipe.repeat ?? {};
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 60) problems.push("repeat: needs minutes, a whole number from 1 to 60");
  }
  if (problems.length) throw new Error(`Bad recipe:\n  ${problems.join("\n  ")}`);
  return recipe;
}

async function exec(sandbox, label, cmd, args, options) {
  const { result } = await sandbox.runCommand(cmd, args, { timeoutMs: 600_000, ...options });
  if (result.exit_code !== 0 || result.error) {
    const detail = `${result.error ?? ""}\n${result.stdout}\n${result.stderr}`.trim().slice(-3000);
    throw new Error(`${label} failed (exit ${result.exit_code}):\n${detail}`);
  }
  return result.stdout;
}

const CALL = `
import sys, urllib.request
path, body = sys.argv[1], sys.stdin.buffer.read()
token = open("${DIR}/token").read().strip()
request = urllib.request.Request("http://127.0.0.1:${PORT}" + path, data=body or None, headers={"X-Bottle-Token": token})
sys.stdout.buffer.write(urllib.request.urlopen(request, timeout=30).read())
`;
/** Talks to the terminal server from inside the sandbox. */
const call = (sandbox, path, body = "") =>
  exec(sandbox, `terminal ${path}`, "python3", ["-c", CALL, path], { stdin: body, timeoutMs: 60_000 });

const state = async (sandbox) => JSON.parse(await call(sandbox, "/state"));

async function waitForText(sandbox, needle, { from = 0, timeoutMs = 180_000, step = 1000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let output = "";
  while (Date.now() < deadline) {
    try {
      output = await call(sandbox, "/output");
      if (output.slice(from).includes(needle)) return output;
      if ((await state(sandbox)).exited) break;
    } catch (error) {
      if (!/refused/i.test(error.message)) throw error; // server still starting
    }
    await pause(step);
  }
  throw new Error(`The debugger never printed ${JSON.stringify(needle)}. Last output:\n${output.slice(-3000)}`);
}

/** Wait for a repeated test to fail. Returns how many runs it took. */
async function waitForFailure(sandbox, needle, { minutes, step = 1000, log }) {
  const deadline = Date.now() + minutes * 60_000;
  const runs = async () => Number(await exec(sandbox, "run count", "cat", [`${DIR}/runs`]));
  let seen; // the run that showed the prompt on the previous look
  let output = "";
  let nextLog = Date.now() + 30_000;
  while (Date.now() < deadline) {
    await pause(step);
    let exited;
    try {
      ({ exited } = await state(sandbox));
      output = (await call(sandbox, "/tail")).split(NEW_RUN).at(-1);
    } catch (error) {
      if (!/refused/i.test(error.message)) throw error; // server still starting
      continue;
    }
    if (exited) throw new Error(`The test failed without opening its debugger. Last output:\n${output.slice(-3000)}`);
    if (output.includes(needle)) {
      // A passing test may print the prompt too. Only a stopped one is still there on the next look.
      const run = await runs();
      if (run === seen) return run;
      seen = run;
    } else seen = undefined;
    if (Date.now() >= nextLog) {
      log(`Still passing after ${await runs() - 1} runs`);
      nextLog = Date.now() + 30_000;
    }
  }
  throw new Error(`The test never failed: ${await runs() - 1} runs passed in ${minutes} min. Raise repeat.minutes to keep trying for longer.`);
}

const newToken = () => randomBytes(24).toString("base64url");
const setToken = (sandbox, token) => sandbox.files.upload(`${DIR}/token`, token);

async function destroy(sandbox) {
  await sandbox.destroy();
  await sandbox.waitUntilDestroyed();
}

/** Run a recipe until its debugger stops, then save the whole machine. */
export async function freeze(client, recipe, { log = () => {}, step } = {}) {
  checkRecipe(recipe);
  log("Starting a sandbox");
  const sandbox = await client.createSandbox({
    shape: "s-1vcpu-1gb",
    rootfs: "devbox:1",
    egress: ["@github", "@pypi"],
    timeout_minutes: 30 + (recipe.repeat?.minutes ?? 0),
    labels: { app: "bug-in-a-bottle", bottle: recipe.name },
  });
  let snapshot;
  try {
    const { region } = (await client.getSandbox(sandbox.id)).data; // the create response leaves it out
    log("Fetching the code");
    await exec(sandbox, "mkdir", "mkdir", ["-p", `${DIR}/web`]);
    const git = (...args) => exec(sandbox, `git ${args[0]}`, "git", ["-C", REPO, ...args]);
    await exec(sandbox, "git init", "git", ["init", "-q", REPO]);
    await git("fetch", "-q", "--depth", "1", recipe.repo, recipe.commit);
    await git("checkout", "-q", recipe.commit);
    if (recipe.testsFrom) {
      await git("fetch", "-q", "--depth", "1", recipe.repo, recipe.testsFrom.commit);
      await git("checkout", recipe.testsFrom.commit, "--", ...recipe.testsFrom.paths);
    }

    log("Installing dependencies");
    await exec(sandbox, "venv", "uv", ["venv", "-q", `${DIR}/venv`]);
    await exec(sandbox, "install", "sh", ["-c", `cd ${REPO} && exec uv pip install -q --python ${PYTHON} "$@"`, "sh", ...recipe.install]);

    log(recipe.repeat ? `Rerunning the test until it fails, for up to ${recipe.repeat.minutes} min` : "Running the test until it crashes");
    const xterm = dirname(createRequire(import.meta.url).resolve("@xterm/xterm/package.json"));
    const uploads = {
      "server.py": join(ROOT, "guest/server.py"),
      ...(recipe.repeat && { "repeat.py": join(ROOT, "guest/repeat.py") }),
      "web/index.html": join(ROOT, "guest/index.html"),
      "web/app.js": join(ROOT, "guest/app.js"),
      "web/xterm.js": join(xterm, "lib/xterm.js"),
      "web/xterm.css": join(xterm, "css/xterm.css"),
    };
    for (const [to, from] of Object.entries(uploads)) await sandbox.files.upload(`${DIR}/${to}`, readFileSync(from));
    await sandbox.files.upload(`${DIR}/info.json`, JSON.stringify({ title: recipe.title, pr: recipe.pr }));
    await setToken(sandbox, newToken()); // replaced in every opened copy
    await sandbox.processes.create({
      cmd: "python3",
      args: [
        `${DIR}/server.py`, "--port", String(PORT), "--cwd", `${REPO}/${recipe.cwd ?? ""}`,
        "--web", `${DIR}/web`, "--token-file", `${DIR}/token`, "--info", `${DIR}/info.json`,
        "--", ...(recipe.repeat ? ["python3", `${DIR}/repeat.py`, `${DIR}/runs`] : []), PYTHON, ...recipe.command,
      ],
    });
    let runs;
    if (recipe.repeat) {
      runs = await waitForFailure(sandbox, recipe.prompt, { minutes: recipe.repeat.minutes, step, log });
      log(`Caught it on run ${runs}`);
    } else await waitForText(sandbox, recipe.prompt, { step });
    const before = await state(sandbox);

    log("Freezing the machine, memory included");
    snapshot = await sandbox.createSnapshot({ type: "full", name: recipe.name });
    const deadline = Date.now() + 5 * 60_000;
    while (snapshot.status === "creating" && Date.now() < deadline) {
      await pause(step ?? 1500);
      snapshot = await client.snapshots.get(snapshot.id);
    }
    if (snapshot.status !== "ready") throw new Error(`Snapshot ${snapshot.id} is ${snapshot.status}`);
    return {
      name: recipe.name, title: recipe.title, pr: recipe.pr, snapshotId: snapshot.id, region, sizeBytes: snapshot.size_bytes,
      nonce: before.nonce, debuggerPid: before.debuggerPid, prompt: recipe.prompt, runs, createdAt: new Date().toISOString(),
    };
  } finally {
    // Paused and running sandboxes both use up the plan's limit, so always clean up.
    await destroy(sandbox).catch((error) => log(`Could not destroy ${sandbox.id}: ${error.message}`));
  }
}

/** Start a fresh copy of a frozen machine and return its private link. */
export async function open(client, bottle, { minutes = 30, log = () => {} } = {}) {
  log("Restoring the machine");
  const sandbox = await client.createSandbox({
    snapshot_id: bottle.snapshotId,
    // Without this CreateOS picks a region near the caller, where the snapshot cannot be restored.
    ...(bottle.region && { region: bottle.region }),
    ingress_enabled: true,
    egress: ["@off"], // visitors get a shell; it must not reach the internet
    timeout_minutes: minutes,
    labels: { app: "bug-in-a-bottle", bottle: bottle.name },
  });
  try {
    const token = newToken();
    await setToken(sandbox, token);
    const now = await state(sandbox);
    if (now.nonce !== bottle.nonce || now.debuggerPid !== bottle.debuggerPid || now.exited) {
      throw new Error("The machine came back, but not with the frozen debugger still running.");
    }
    return { sandbox, url: `${sandbox.previewUrl(PORT).replace(/\/$/, "")}/#${token}`, minutes };
  } catch (error) {
    await destroy(sandbox).catch(() => {});
    throw error;
  }
}

/** Prove that a restored debugger still answers, then throw the copy away. */
export async function verify(client, bottle, { log = () => {}, step } = {}) {
  const { sandbox, url } = await open(client, bottle, { minutes: 10, log });
  try {
    const before = await call(sandbox, "/output");
    const answer = String(6 * 7 * 1009);
    await call(sandbox, "/input", "p 6*7*1009\n");
    await waitForText(sandbox, answer, { from: before.length, timeoutMs: 20_000, step });
    const page = await fetch(url.split("#")[0]).then((r) => `HTTP ${r.status}`, (e) => `unreachable: ${e.cause?.code ?? e.message}`);
    return { debuggerAnswered: true, sameMemory: true, publicPage: page };
  } finally {
    await destroy(sandbox);
  }
}
