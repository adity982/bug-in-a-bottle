import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { open } from "./bottle.mjs";

const WEB = join(dirname(fileURLToPath(import.meta.url)), "../launcher");
const DAY = 24 * 60 * 60_000;
const NAME = /^[a-z0-9][a-z0-9-]{0,60}$/;
const GONE = new Set(["destroying", "destroyed", "failed"]);
const escape = (text) => String(text).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * Serves /b/<name>: a permanent page whose button opens a fresh copy.
 * Viewing the page never starts anything, so link previews and crawlers are free.
 */
export function createLauncher(client, {
  dir = "bottles", minutes = 10, maxOpen = 1, perDay = 8, perVisitor = 3,
  ipHeader, openCopy = open, now = Date.now, log = () => {},
} = {}) {
  let opened = []; // { at, visitor } for the last 24 hours, in memory only
  let pending = 0;
  let queue = Promise.resolve();

  const load = (name) => {
    const file = join(dir, `${name}.json`);
    return NAME.test(name) && existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined;
  };
  const refuse = (status, message) => ({ status, body: { message } });

  function overLimit(visitor) {
    opened = opened.filter((o) => o.at > now() - DAY);
    if (opened.filter((o) => o.visitor === visitor).length >= perVisitor) return refuse(429, "You have opened this a few times today. Please try again tomorrow.");
  }

  async function start(bottle, visitor, stillThere) {
    const limited = overLimit(visitor);
    if (limited) return limited;
    if (!stillThere()) return refuse(499, "Visitor left.");
    // Counted from CreateOS, not memory, so a restarted or sleeping host cannot forget.
    const recent = await client.listSandboxes({ labels: { app: "bug-in-a-bottle" }, limit: 500 });
    const running = recent.filter((s) => !GONE.has(s.status));
    if (running.length >= maxOpen) {
      const ends = running.map((s) => Date.parse(s.data.expires_at)).filter(Number.isFinite);
      const left = ends.length ? Math.max(1, Math.ceil((Math.min(...ends) - now()) / 60_000)) : undefined;
      return refuse(503, `Someone else is using a copy right now. ${left ? `It will be free in about ${left} min.` : "Please try again in a few minutes."}`);
    }
    if (recent.filter((s) => Date.parse(s.data.created_at) > now() - DAY).length >= perDay) {
      return refuse(429, "Today's copies have all been used. Please try again tomorrow.");
    }
    opened.push({ at: now(), visitor }); // failed starts count too: they use up the plan's daily limit
    const { sandbox, url } = await openCopy(client, bottle, { minutes });
    if (!stillThere()) {
      await sandbox.destroy();
      return refuse(499, "Visitor left.");
    }
    log(`Opened ${bottle.name} as ${sandbox.id}`);
    return { status: 200, body: { url } };
  }

  /** One at a time, so two clicks cannot both take the last free slot. */
  function enqueue(...args) {
    if (pending >= maxOpen) return refuse(503, "Someone else is opening a copy right now. Please try again in a minute.");
    pending++;
    const result = queue.then(() => start(...args)).finally(() => { pending--; });
    queue = result.catch(() => {});
    return result;
  }

  const visitorOf = (req) => (ipHeader && req.headers[ipHeader.toLowerCase()]) || req.socket.remoteAddress;

  return createServer(async (req, res) => {
    const send = (status, body, type) => {
      if (res.destroyed) return;
      res.writeHead(status, {
        "Content-Type": type, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff", "X-Robots-Tag": "noindex",
        "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
      });
      res.end(req.method === "HEAD" ? undefined : body);
    };
    const json = ({ status, body }) => send(status, JSON.stringify(body), "application/json");
    try {
      const path = (req.url ?? "").split("?")[0];
      const reading = req.method === "GET" || req.method === "HEAD";
      if (reading && path === "/healthz") return send(200, "ok", "text/plain");
      if (reading && path === "/launch.js") return send(200, readFileSync(join(WEB, "launch.js")), "text/javascript; charset=utf-8");
      if (reading && path === "/launch.css") return send(200, readFileSync(join(WEB, "launch.css")), "text/css; charset=utf-8");
      const [, name, action] = path.match(/^\/b\/([^/]+)(\/open)?$/) ?? [];
      const bottle = name && load(name);
      if (!bottle) return send(404, "There is no saved bug at this link.", "text/plain; charset=utf-8");
      if (reading && !action) {
        const fix = /^https:\/\//.test(bottle.pr ?? "") ? `<p><a href="${escape(bottle.pr)}" rel="noreferrer">See the pull request</a></p>` : "";
        const caught = bottle.runs > 1 ? `<p>It fails only sometimes. This is run ${Number(bottle.runs)}, after ${bottle.runs - 1} that passed.</p>` : "";
        const page = readFileSync(join(WEB, "page.html"), "utf8");
        const values = { TITLE: escape(bottle.title), MINUTES: String(minutes), FIX: fix, CAUGHT: caught };
        return send(200, page.replace(/{{(\w+)}}/g, (_, key) => values[key]), "text/html; charset=utf-8");
      }
      if (req.method !== "POST" || !action) return send(405, "Method not allowed", "text/plain");
      // Other sites cannot send this header without permission, so they cannot spend copies.
      if (req.headers["x-bottle-launch"] !== "1") return json(refuse(403, "Please use the button on the page."));
      json(await enqueue(bottle, visitorOf(req), () => !res.destroyed));
    } catch (error) {
      log(`Could not open a copy: ${error.message}`);
      if (error.statusCode === 429) return json(refuse(503, "All copies are in use or today's limit is reached. Please try again later."));
      json(refuse(502, "The copy could not be started. Please try again in a minute."));
    }
  });
}
