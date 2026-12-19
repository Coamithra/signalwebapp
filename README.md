# Signal Web App

A local web UI for Signal — run your Signal Desktop as a **browser tab** instead of a
separate window. It bridges to your already-running Signal Desktop via the Chrome
DevTools Protocol (CDP), so there's **no reimplementation of Signal's encryption** and
**no separate login**: it rides on the real app, always current.

```
Browser tab (vanilla JS UI)  <—REST + SSE—>  Node server  <—CDP—>  Signal Desktop (:9222)
```

- **Zero dependencies.** Pure Node built-ins + vanilla JS. No `npm install`, no build step.
- **Realtime.** New messages, send receipts, and typing flow in over Server-Sent Events.
- **Non-invasive reads.** Loading a chat's history does **not** move your real Signal window.
- **Local only.** The server binds to `127.0.0.1` and CDP is localhost-only. Nothing is exposed, and the API refuses writes from other websites open in your browser.

## Requirements

- **Signal Desktop**, installed and logged in.
- **Node.js ≥ 22** (for the built-in global `fetch` and `WebSocket`) — https://nodejs.org.
- **Windows** for the one-click launcher and autostart scripts. The server + UI are
  cross-platform; on macOS/Linux just launch Signal with the debug flag yourself (below).

## Get the code

```bash
git clone https://github.com/Coamithra/signalwebapp.git
cd signalwebapp
```

There is **no `npm install`** — the app has zero dependencies.

## Run it

### Easiest (Windows): double-click `start.bat`

[`start.bat`](start.bat) launches Signal into the system tray with remote debugging, starts
the local server, and opens the tab in your browser. Keep its console window open while you
use Signal; close it (or Ctrl+C) to stop.

### Manual / cross-platform

**1. Launch Signal with remote debugging** (quits any running Signal and relaunches it in the tray):

```powershell
npm run launch-signal
```

This runs [`scripts/launch-signal.ps1`](scripts/launch-signal.ps1). To do it by hand:
- **Windows:** `& "$env:LOCALAPPDATA\Programs\signal-desktop\Signal.exe" --remote-debugging-port=9222 --start-in-tray`
- **macOS:** `/Applications/Signal.app/Contents/MacOS/Signal --remote-debugging-port=9222`
- **Linux:** `signal-desktop --remote-debugging-port=9222`

**2. Start the server:** `npm start` — or `npm run reboot`, which frees port 7700 first (handy when restarting after a change).

**3. Open the tab:** http://127.0.0.1:7700 — pin it and you're done.

> The status dot (top-left) is **green** when connected to Signal, **amber** while
> connecting, **red** if Signal isn't reachable (relaunch it with the debug port).

## Autostart on login (set it and forget it)

So the tab is just *there* after you boot — double-click [`install-autostart.bat`](install-autostart.bat),
or run:

```powershell
npm run autostart:install     # remove later with: npm run autostart:remove
```

This drops a hidden launcher in your Startup folder ([scripts/autostart.ps1](scripts/autostart.ps1)
via a tiny VBScript shim) that, on each login:

1. **Ensures Signal has the debug port.** Signal's own "Open at login" launches it
   *without* `--remote-debugging-port`, so the launcher quietly relaunches Signal into the
   system tray *with* the flag if the port isn't already open.
2. **Starts the bridge server** hidden and detached (no console window).

It's idempotent — if everything's already running, it does nothing.

> **Recommended:** once the autostart is installed, turn **off** Signal's own
> *Settings → General → "Start Signal on system boot"* and keep *"Minimize to system
> tray"* on. The launcher then starts Signal once, cleanly, with the flag — no
> redundant relaunch on boot. (Leaving Signal's boot option on still works; the launcher
> just reconciles it with a quick invisible relaunch.)

**Then, on the Chrome side** (one-time): open http://127.0.0.1:7700, **right-click the
tab → Pin**, and set Chrome **Settings → On startup → Continue where you left off**.
Now the pinned tab reopens with Chrome and reconnects on its own — if it loads before the
server is ready, the status dot goes amber→green and the chat list fills in automatically.

## Troubleshooting

| Symptom | Fix |
|---------|-----|
| Status dot **red** / "Cannot reach Signal Desktop" | Signal isn't running with the debug port. Run `npm run launch-signal` (or `start.bat`). Signal's normal shortcut/login-launch does **not** include the flag. |
| `npm start` keeps printing "not connected yet, still retrying" | The server retries on its own while Signal loads; if it never connects, Signal needs `--remote-debugging-port=9222` (same as above). |
| Empty/black right pane, or the list won't scroll | Hard-refresh the tab (Ctrl+Shift+R) to pick up the latest assets. |
| Tab stuck "connecting" after a Signal update | Signal may have changed internals. Restart the server; if it persists, the fix is usually localized to [`src/page-api.js`](src/page-api.js). |
| Port 7700 already in use | Usually the previous server still running: `npm run reboot` stops it and starts a fresh one. Or use another port: `set PORT=7800 && npm start` (PowerShell: `$env:PORT=7800; npm start`). |

## What works

- Conversation list (sorted, pinned, unread badges, mute/typing indicators)
- Message history with day dividers, group sender names, delivery/read ticks, reactions
- Sending text messages (Enter to send, Shift+Enter for newline)
- **Text formatting and emoji shortcodes** — type `*bold*`, `_italic_`, `~strikethrough~`,
  `` `monospace` `` or `||spoiler||` and it sends as real Signal formatting (the recipient
  sees it styled, in any Signal client), and `:shrug:` becomes 🤷 as you type — using
  Signal's own shortcode list. Backslash escapes a marker you meant literally (`\_like this\_`).
  Incoming messages with formatting render styled too; spoilers are click-to-reveal.
- Attachments rendered inline (images, video, audio; short clips loop silently in view), with
  other files as downloadable chips
- Live updates via SSE; auto-reconnect if Signal restarts or reloads
- **@mentions in groups** — type `@` to pick a member; it goes out as a real Signal mention, so it notifies them. Mentions in messages are highlighted (yours stand out), and a chat with unread mentions of you shows `@` beside its badge.
- **Held sends after a safety number change** — when Signal holds your message because a contact's safety number changed, a banner over the composer offers Signal's own two choices: *Send anyway* or *Don't send*.
- Sending GIFs via a built-in picker (`/gif` command or the **GIF** button), powered by Giphy
- **Auto-TLDR for YouTube links** — toggle it per chat (thread header → ⋮ options menu). When
  on, a YouTube link *you* post in that chat gets a short auto-summary, generated from the
  video's transcript by Claude, followed by a verbatim quote and a **"For context"** line on who
  the channel is and how the video's claims hold up (web-researched; `TLDR_CONTEXT=0` turns just
  that part off). It calls the Claude API with your `ANTHROPIC_API_KEY` (see Configuration). The
  transcript is fetched directly (zero-dep); if YouTube bot-gates that, it falls back to
  [`yt-dlp`](https://github.com/yt-dlp/yt-dlp) **when it's installed** — optional, set
  `TLDR_YTDLP=0` to never spawn it.

## Configuration

| Env var            | Default       | Purpose                          |
|--------------------|---------------|----------------------------------|
| `PORT`             | `7700`        | Web server port                  |
| `SIGNAL_CDP_PORT`  | `9222`        | Signal Desktop remote-debug port |
| `SIGNAL_CDP_HOST`  | auto (probe)  | Pin the CDP host. Unset: probe `127.0.0.1` then `::1` and accept whichever exposes Signal. Set to one host (e.g. `127.0.0.1`) as an escape hatch. |
| `GIPHY_API_KEY`    | (unset)       | Enables the `/gif` picker. Free key from [developers.giphy.com](https://developers.giphy.com); until it's set, the picker shows a hint. |
| `GIPHY_RATING`     | `g`           | Max content rating for GIF results (`g`, `pg`, `pg-13`, `r`). |
| `ANTHROPIC_API_KEY` | (unset)      | Enables auto-TLDR: the summaries come from the Claude API and are billed to this key (from [platform.claude.com](https://platform.claude.com)). It stays on the server; until it's set, the per-chat toggle shows a hint. Each call's token counts are logged, so the cost shows in the server log. |
| `TLDR_MODEL`       | `claude-opus-5-5` | Model used for both calls. `claude-sonnet-5-5` is cheaper. Not a Haiku model: the research call's web search/fetch tools need Sonnet 4.6+ or Opus 4.6+. |
| `TLDR_EFFORT`      | `medium`      | Reasoning effort (`low`…`max`). `low` is slightly faster and still good; above `medium` buys little on a summarization task. |
| `TLDR_CONTEXT`     | `1` (on)      | The **"For context"** block appended to each summary — who the channel is, and how the video's claims hold up. It's a second Claude API call per link, this one with web search and the bigger share of the cost, and the summary waits on it: typically ~10-80s, capped at 5 minutes. Set to `0` to keep summaries only. |
| `TLDR_YTDLP`       | `1` (on)      | If [`yt-dlp`](https://github.com/yt-dlp/yt-dlp) is on `PATH`, it's used as a transcript fallback when YouTube blocks the direct fetch. Set to `0` to never spawn it (direct fetch only). |

## Architecture

| File | Responsibility |
|------|----------------|
| [`src/cdp.js`](src/cdp.js) | Generic CDP client. Tracks Signal's **isolated** execution context (where its internals live) across reloads; auto-reconnects. |
| [`src/page-api.js`](src/page-api.js) | The JS injected **into Signal's context**. Defines `window.__sb` (list/read/send/typing) and a redux subscriber that queues realtime change events. |
| [`src/bridge.js`](src/bridge.js) | Composes CDP + injected API into clean async methods; drains the in-page event queue and emits realtime events. |
| [`src/server.js`](src/server.js) | HTTP server: REST API, SSE stream, static UI. Binds to localhost only. |
| [`src/youtube.js`](src/youtube.js) | Detects YouTube links in a message and fetches a video's transcript (zero-dep). Re-probe here if YouTube changes and auto-TLDR stops working. |
| [`src/tldr.js`](src/tldr.js) | Auto-TLDR: per-chat settings, the two Claude calls, and the watcher that turns a posted YouTube link into a summary. Reuses the bridge's `getMessages`/`sendText`. |
| [`src/claude-api.js`](src/claude-api.js) | The Claude Messages API over Node's built-in `fetch` (zero-dep): request headers, `pause_turn` resume, and error mapping. |
| [`public/`](public/) | The UI — `index.html`, `style.css`, `app.js`. |

### Why this approach

Signal has no official web client by design. Rather than reimplement the Signal
Protocol (X3DH, Double Ratchet, the `textsecure` service layer) — which is enormous
and whose unofficial clients Signal expires every few months — this rides on the real
Signal Desktop. Signal Desktop's app code (`ConversationController`, `reduxStore`,
`conversation.enqueueMessageForSend`, …) is reachable from CDP in the renderer's
**isolated context**, so we call it directly. See [`PLAN.md`](PLAN.md) for the full
research notes and the alternatives considered.

## Caveats

- Signal Desktop must be running with `--remote-debugging-port`.
- These are **undocumented internals**; a future Signal version can rename them.
  The injected API is small and centralized ([`src/page-api.js`](src/page-api.js)) so
  it's easy to repair if something moves.
- Opening a chat marks it read (clearing its unread badge), which sends read receipts
  per your Signal settings — same as Signal Desktop. The `markRead` endpoint
  (`POST /api/conversations/:id/read`) drives this; merely loading history without
  opening the thread does not mark anything read.

## Contributing

Work is tracked on a local Trello board. See [CLAUDE.md](CLAUDE.md) for the board, the commands and the rules every change follows, and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for how the pieces connect (especially the CDP isolated-context gotcha — read it before touching the bridge).

## Roadmap

Tracked on a local board; [`PLAN.md`](PLAN.md) holds the original research notes. Near-term: group info & member lists, message search, and disappearing-message UI.

---

> **Disclaimer:** Unofficial, not affiliated with or endorsed by Signal. It drives Signal
> Desktop's undocumented internals via the Chrome DevTools Protocol, which can break on any
> Signal update. Use at your own risk; it runs entirely on your machine (localhost only).
