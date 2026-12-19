# CLAUDE.md

Signal Web App is a local web UI for Signal that you open as a browser tab. It does not reimplement Signal's protocol: a Node server bridges to the user's already-running Signal Desktop over the Chrome DevTools Protocol (CDP) and calls Signal's own internal functions. Browser tab (vanilla JS) to server over REST + SSE, server to the Signal Desktop renderer on port 9222 over CDP.

## Commands

```bash
npm run launch-signal   # relaunch Signal with --remote-debugging-port=9222 (tray)
npm start               # server on http://127.0.0.1:7700
npm run dev             # same, restarting on file changes (node --watch)
npm run reboot          # free port 7700 and restart; runs the server from its own checkout, so inside a worktree it starts that worktree's code
npm test                                                    # node's built-in runner over test/*.test.mjs
node --test test/format.test.mjs                            # one test file
node --test --test-name-pattern="linkSpans" test/format.test.mjs   # tests matching a name
node -e "import('./src/page-api.js').then(m=>new Function(m.INSTALL_SCRIPT))"   # syntax-check the injected page API
npm run gen-emoji-map   # regenerate the generated emoji files after a Signal update
```

There is no install, build step, linter or typechecker. `npm run autostart:install` wires up login autostart on Windows (see README).

## Workflow specifics

The card, worktree and PR flow is the global runbook; this project's values:

- Board: Signal Web App, id `6a353dfe`, on the local backend, so every board command needs `--backend local`. Lists: To Do / Doing / Done. Pick up with `trello --backend local --board 6a353dfe grab --from "To Do" --to "Doing"`.
- Default branch: `main`.
- Worktrees: `.trees/<branch>` (gitignored). There is nothing to install, so a fresh worktree runs as is, with one gap: the server reads `.env` and `.tldr-settings.json` from the root of its own checkout, and both are gitignored. Copy the root checkout's `.env` into the worktree when the change needs the GIF picker (`GIPHY_API_KEY`) or auto-TLDR (`ANTHROPIC_API_KEY`); without `.tldr-settings.json` a worktree server starts with auto-TLDR off in every chat.
- Verification gate: `npm test`, then a hands-on check. The tests reach only the DOM-free logic: `public/format.js` (including `renderFormatted`'s linkification, through a fake `document`), `public/ui-logic.js`, the pure helpers of `src/tldr.js` (including the shape of both Claude request bodies), `src/claude-api.js` against a fake `fetch`, the pure helpers of `src/youtube.js` (link parsing and the yt-dlp argument building), and, in `test/bridge.test.mjs`, the several-servers guard in `src/page-api.js` and `src/bridge.js` plus the `messagesAdded` wrapper `INSTALL_SCRIPT` installs and the drain loop outliving a start before Signal is ready, and, in `test/link-preview.test.mjs`, `sendText` writing a link preview's image to disk, and, in `test/mentions-page.test.mjs`, how `page-api.js` inlines @mentions, lists group members and reports sends held behind a changed safety number (the injected scripts run against a fake `window` through a fake CDP client), and, in `test/server-guards.test.mjs`, `src/body-ranges.js` and `src/request-guard.js`. Nothing that touches a real CDP connection, the server or a real DOM is covered (notably the emoji popup's state machine in `app.js`). So also: run Signal (`npm run launch-signal`) and `npm start`, check `GET /api/status` returns `{"status":"ready", ...}`, exercise the change in a browser with claude-in-chrome, and confirm no console errors.

## Cost gates and test safety

- Do all send and receive testing in "Note to Self", so nothing reaches a real contact. Delete-for-everyone always fails in Note to Self (there is no other recipient), so verifying it needs a real recent message: ask the user before doing that.
- Opening a thread in the UI marks it read, which sends read receipts per the user's Signal settings. Loading history without opening the thread does not.
- Every TLDR run (automatic on a posted YouTube link in a chat with auto-TLDR on, "Summarize in chat", or Retry) makes billed Claude API calls on the user's `ANTHROPIC_API_KEY`: one for the summary and a second, web-researched one for the "For context" block unless `TLDR_CONTEXT=0`.

## Rules

- No new runtime dependencies without a very good reason: Node built-ins only (`http`, global `fetch`/`WebSocket`), a vanilla JS frontend, no build step, no framework. Zero-dep is a feature (instant start, no supply-chain surface).
- ESM everywhere (`"type": "module"`). The injected `page-api.js` body is plain ES5-ish for safety in Signal's context, but Electron is modern, so async and `const` are fine.
- The frontend builds DOM with `createElement`, never `innerHTML`, for any message-, conversation- or contact-derived content: message bodies are attacker-influenced (XSS). The `el()` helper's `html:` option is for trusted static markup only.
- Localhost only: never bind the server to a non-loopback interface, which would expose the user's Signal.
- Pure frontend logic goes in `public/ui-logic.js`, not `app.js`, so `npm test` can reach it. Nothing in `ui-logic.js` may touch a browser global (`document`, `window`, `localStorage`, `fetch`); anything needing one takes it as an argument (storage is passed in as the raw stored string).
- Validate on the server anything a route hands to Signal's send path (`sanitizeBodyRanges` in `src/body-ranges.js` for formatting and mention ranges, the one-emoji check on reactions): it goes straight into Signal.
- npm scripts run Node scripts, never `.sh` files: npm resolves `bash` through its PATH, which on Windows can find WSL's `bash.exe` in System32 rather than Git's and die with `execvpe(/bin/bash) failed`. `scripts/reboot.sh` is only a one-line wrapper around `reboot.mjs`.

## Traps

- Signal must run with `--remote-debugging-port=9222`. Its own login-launch and Start Menu shortcut do not pass the flag; use `npm run launch-signal` or the autostart.
- Signal's internals (`ConversationController`, `reduxStore`, `reduxActions`, conversation models) live in the renderer's isolated execution context, not the main world. A plain `Runtime.evaluate` targets the main world and sees `undefined` for everything. `src/cdp.js` always targets the isolated context; an ad-hoc probe must target its id too.
- The internals are undocumented and can change between Signal versions. When something breaks after a Signal update, the fix is almost always localized to `src/page-api.js`: re-probe with a small CDP `Runtime.evaluate` in the isolated context.
- Signal's redux composer and conversation actions that assume the conversation is open in Signal's own window (`processAttachments`/`sendMultiMediaMessage`, `setQuoteByMessageId`, `markConversationRead`) do nothing when driven headlessly. `docs/signal-internals.md` has the paths that do work.
- `src/page-api.js` is one big template literal, so a `/` inside a regex literal must be written `\\/`, or the template silently turns it into a `//` line comment. The syntax check under Commands catches it.
- `window.__sb` is one global in Signal's one renderer, shared by every server bridged to it (each checkout's `npm start`, on its own port), and the last to inject wins. Each server stamps the API it injects, checks the stamp on every call and puts its own back when another server's is there, and drains realtime events through a queue of its own, so servers from two current checkouts both work. Each logs `[bridge] another server is bridged to this Signal: <checkout> on port <port> ...` and lists the other under `rivals` in `GET /api/status`. Stop the rival anyway while testing a `page-api.js` change: the two swap the API on every call, which muddies timing and logs. A rival with id `unstamped` is a checkout from before the guard: its own calls run whichever API was injected last (the old `window.__sb.<newMethod> is not a function` or stale response shape), and it drains the shared `window.__sbQueue` itself, so realtime events are split between the servers. Once its API has been replaced it leaves no trace, so the `unstamped` entry lapsing after 60s does not mean that server stopped. The redux subscriber is installed once per renderer (`window.__sbSubscribed`), so a change to it takes effect when Signal reloads, not when a server restarts.
- `public/emoji-shortcodes.js` and `public/emoji-tags.js` are generated: never hand-edit them. Re-run `npm run gen-emoji-map`, which reads Signal's own emoji data so the shortcodes match Signal's exactly.

## Docs

- `docs/ARCHITECTURE.md`: how the pieces connect, the CDP layer, and the file map. Read to find which file owns what.
- `docs/signal-internals.md`: what each operation (list, read, send text and media, formatting, GIFs, link previews, quotes, edit, delete, mark read, react, realtime) calls inside Signal and the traps found probing it. Read before changing `page-api.js` or a route that calls Signal.
- `docs/frontend.md`: link rendering, jumbomoji, autoplaying clips, the emoji autocomplete, composer undo and loading older history. Read before changing `public/`.
- `docs/tldr.md`: the auto-TLDR pipeline, the "For context" pass, its status bubble, "Summarize in chat" and the configured state. Read before changing `src/tldr.js`, `src/youtube.js` or `src/claude-api.js`.
- `README.md`: user-facing setup and the environment variable table (Configuration).
- `PLAN.md`: background research on Signal internals and the alternative approaches considered.
