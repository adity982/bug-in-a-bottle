// The token sits in the URL fragment, which browsers never send to a server.
const headers = { "X-Bottle-Token": location.hash.slice(1) };
const status = document.getElementById("status");
const box = document.getElementById("term");
const term = new Terminal({ convertEol: true, cursorBlink: true, fontSize: 14, scrollback: 5000, theme: { background: "#101418" } });
term.open(box);

const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const post = (path, body) => fetch(path, { method: "POST", headers, body });

function fit() {
  const screen = box.querySelector(".xterm-screen").getBoundingClientRect();
  if (!screen.width) return;
  const cols = Math.max(20, Math.floor((box.clientWidth - 40) / (screen.width / term.cols)));
  const rows = Math.max(5, Math.floor((box.clientHeight - 20) / (screen.height / term.rows)));
  term.resize(cols, rows);
  post("resize", JSON.stringify({ rows, cols })).catch(() => {});
}

// Sent one at a time so fast typing cannot arrive out of order.
let sending = Promise.resolve();
let echo = false;
term.onData((data) => {
  if (echo) term.write(data === "\r" ? "\n" : data);
  const text = echo ? data.replace(/\r/g, "\n") : data;
  sending = sending.then(() => post("input", text)).catch(() => {});
});

async function run() {
  let since = 0;
  let ready = false;
  for (;;) {
    try {
      if (!ready) {
        const res = await fetch("state", { headers });
        if (res.status === 403) { status.textContent = "This link is not valid, or it was replaced by a newer one."; return; }
        if (!res.ok) throw new Error(res.status);
        const state = await res.json();
        echo = Boolean(state.pipe);
        document.getElementById("title").textContent = state.title;
        if (/^https:\/\//.test(state.pr ?? "")) { const a = document.getElementById("pr"); a.href = state.pr; a.hidden = false; }
        fit();
        term.focus();
        ready = true;
      }
      const res = await fetch(`output?since=${since}`, { headers });
      if (!res.ok) throw new Error(res.status);
      term.write(new Uint8Array(await res.arrayBuffer()));
      since = Number(res.headers.get("X-Next"));
      if (res.headers.get("X-Exited") === "1") { status.textContent = "The debugger has exited. Open a new copy to start again."; return; }
      status.textContent = "Live: stopped at the crash.";
    } catch {
      ready = false;
      status.textContent = "Connection lost. Retrying…";
      await wait(1500);
    }
  }
}
let resizing;
addEventListener("resize", () => { clearTimeout(resizing); resizing = setTimeout(fit, 150); });
run();
