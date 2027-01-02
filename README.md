# Bug in a Bottle

Freeze a failing test while it is stopped in its debugger, then reopen that exact
moment from a link. Runs on [CreateOS Sandbox](https://github.com/NodeOps-app/createos-sandbox).

**Status:** working prototype. On 2026-12-30 a real `markitdown` crash was frozen on
CreateOS (45 s), its machine destroyed, and a copy reopened (8 s) with the same
memory and a debugger that still answered in the browser.

## Use it

1. Get an API key at https://createos.sh/app/profile
2. `npm install`, copy `.env.example` to `.env`, and put the key in it
3. Run:

```sh
node src/cli.mjs freeze recipes/markitdown-2486.json
node src/cli.mjs verify markitdown-2486
node src/cli.mjs open markitdown-2486 30
```

`verify` is the important one: it restores a copy, checks a value that only ever
existed in memory, and makes the frozen debugger do a sum.

## Catch a flaky test

Some tests fail only now and then. Add `repeat` to a recipe and `freeze` reruns the
command, each time in a fresh process, until a run fails. That run is the one it saves:

```json
"repeat": { "minutes": 10 }
```

It gives up after that many minutes (1 to 60). The command must exit with 0 when the
test passes and open a debugger when it fails, as `pytest -x --pdb` does. A test that
hangs is not caught.

## Permanent links

`node src/cli.mjs launch` serves a page for each saved bug at `/b/<name>`. Its button
opens a fresh copy. Viewing the page starts nothing, so link previews cost nothing.
It listens on this computer only unless you set `HOST`.

| Setting | Default | Meaning |
| --- | --- | --- |
| `BOTTLE_MINUTES` | 10 | How long each copy lasts |
| `BOTTLE_MAX_OPEN` | 1 | Copies open at once (Free plan: 1) |
| `BOTTLE_PER_DAY` | 8 | Sandboxes this tool may use in 24 hours, freezes included (Free plan: 10) |
| `BOTTLE_PER_VISITOR` | 3 | Copies a day per IP address; resets if the launcher restarts |
| `HOST`, `PORT` | 127.0.0.1, 8080 | Use `HOST=0.0.0.0` when hosted |
| `CLIENT_IP_HEADER` | none | Header your host sets with the visitor's real address |

## Host it on Render

[render.yaml](render.yaml) has the settings. Push this folder to a GitHub repository, then:

1. In Render, choose New > Blueprint and pick the repository.
2. When asked for `CREATEOS_SANDBOX_API_KEY`, paste your key. It is never stored in the repository.
3. Apply, then open `https://<your-service>.onrender.com/b/markitdown-2486`.

Render's free services sleep after 15 idle minutes, so the first visitor may wait about
a minute. Run only one instance. `bottles/` is committed on purpose: it holds snapshot
ids, which are useless without your key. After freezing a new bug, commit its file there.

## Limits

- `/b/<name>` links work only while the launcher runs, the API key is valid and the saved machine exists.
- The CreateOS Free plan allows one sandbox at a time, so one open copy at a time.
- A snapshot contains everything in memory. Only freeze public code with no secrets.
- Anyone with a link has a shell in that copy. Copies cannot reach the internet and
  expire on their own.

## Test

`npm test` needs Node 20.12+ and Python 3.9+.
