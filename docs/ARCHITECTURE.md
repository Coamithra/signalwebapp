# Architecture

The map of the app: how the pieces connect, how the CDP layer reaches Signal, and which file owns what. How individual operations work is in [signal-internals.md](signal-internals.md), [frontend.md](frontend.md) and [tldr.md](tldr.md).

```
Browser tab (vanilla JS)  <—REST + SSE—>  Node server  <—CDP (ws)—>  Signal Desktop renderer (:9222)
```

## The CDP layer

Signal Desktop runs with context isolation. **Its internals (`ConversationController`, `reduxStore`, `reduxActions`, conversation models, …) live in the renderer's *isolated* execution context — NOT the main world.** A naive `Runtime.evaluate` targets the main world and sees `undefined` for everything. Every evaluate must target the isolated context's id.

- Context ids change on reload/navigation. [src/cdp.js](../src/cdp.js) tracks `Runtime.executionContextCreated` / `…Destroyed` / `…Cleared` and always re-resolves the isolated context. `evaluate()` waits for it and retries once on context loss.
- After any reconnect or context swap, the injected page API must be re-installed ([src/bridge.js](../src/bridge.js) clears its `_injected` flag on `context-changed`).

## File map

| File | Role |
|------|------|
| [src/cdp.js](../src/cdp.js) | Generic CDP client over the built-in `WebSocket`. Probes `127.0.0.1` then `::1` (override with `SIGNAL_CDP_HOST`) for the host actually exposing `background.html`, connects to that page target, tracks the isolated context, auto-reconnects with backoff. |
| [src/page-api.js](../src/page-api.js) | **The contract with Signal.** A string of JS injected into the isolated context. Defines `window.__sb` (ping/list/getMessages/getAttachment/getPreviewImage/getQuoteThumbnail/sendText/sendMedia/warmLinkPreview/editMessage/deleteMessage/sendReaction/markRead/sendTyping) and a redux subscriber that queues change events into `window.__sbQueue`. This is the single place to repair if Signal renames internals. |
| [src/bridge.js](../src/bridge.js) | Composes CDP + page API into clean async methods; runs the 200ms drain loop that turns `__sbQueue` into `'event'` emissions. |
| [src/server.js](../src/server.js) | `http` server: REST routes, SSE stream (`/api/events`), static files. **Binds `127.0.0.1` only.** |
| [src/youtube.js](../src/youtube.js) | YouTube link detection (`findYouTubeUrls` — plural and deduped by video id, with `findYouTubeUrl` a thin wrapper over it — plus `parseVideoId`), `fetchMeta` (title/channel from oEmbed, also what labels the multi-link picker), `fetchThumbnail` (the guaranteed 480×360 `hqdefault.jpg`, the send path's fallback card image when Signal's grab comes back imageless) + transcript fetch: a zero-dep HTTP path (watch page → `captionTracks` → timedtext `json3`), with a `yt-dlp` fallback (if installed; `TLDR_YTDLP=0` disables it) for when YouTube bot-gates the direct fetch. The one place to re-probe if YouTube changes and auto-TLDR stops working. |
| [src/tldr.js](../src/tldr.js) | Auto-TLDR feature: per-chat settings (`.tldr-settings.json`), the two Claude calls (summary + "For context" research) and their prompts, the realtime watcher, the multi-link picker, and the manual **"Summarize in chat"** entry point (`summarizeNow` + the `annotateYouTube` message tagging behind it). Pure orchestration over the bridge's existing `getMessages`/`sendText`; it adds nothing to `page-api.js`/`bridge.js`. |
| [src/claude-api.js](../src/claude-api.js) | The Claude Messages API over built-in `fetch` (zero-dep, no SDK): `createMessage` (headers, refusal fallback, `pause_turn` resume under one deadline) and `errorTag`, which turns every HTTP failure into a fixed `claude-*` tag. `tldr.js` owns the prompts and request bodies; this owns the wire. |
| [public/](../public/) | UI: `index.html`, `style.css`, `app.js`. |
| [public/format.js](../public/format.js) | Message-text formatting, both directions: the composer's markdown-ish syntax + `:shortcode:` emoji → `{ text, bodyRanges }` (`parseFormatting`), Signal's style ranges → DOM (`renderFormatted`), and back to source for the edit box (`toMarkdown`). Also the two lookups behind the composer's shortcode autocomplete: `shortcodeQueryBefore` + `matchShortcodes`, and `linkSpans`, the link detection `renderFormatted` walks alongside the style ranges to make URLs clickable. |
| [public/ui-logic.js](../public/ui-logic.js) | The **DOM-free half of the frontend**: decision logic lifted out of `app.js` so `npm test` can reach it (avatar colour/initials, conversation preview text, the message-menu eligibility rules, the reaction rules (`canReactTo`/`myReaction`/`groupReactions`/`reactionChoices`), attachment kind/icon, the emoji pick-frequency parse + decay/cap maths, `/gif` parsing, the auto-TLDR map eviction, retry error text, the jumbomoji size ladder, the short-clip autoplay threshold, what a quoted reply’s box says). Nothing here may touch a browser global (see `CLAUDE.md`). |
| [public/emoji-shortcodes.js](../public/emoji-shortcodes.js) | **Generated** `:shortcode:` → emoji map (~1900 entries). Regenerate with `node scripts/gen-emoji-map.mjs` (it reads Signal's own `build/emoji-data.json` out of its `app.asar`, so our shortcodes are exactly Signal's). Carries Signal's own `shortNameAlts` too, so `:poop:` works as well as `:hankey:`. |
| [public/emoji-tags.js](../public/emoji-tags.js) | **Generated** shortcode -> synonyms (~7800 tags over ~1800 emoji), the search terms behind `:chef` finding `:cook:`. Same script, but a different Signal source: its **downloaded** emoji search index, not the asar (see emoji shortcode autocomplete in [frontend.md](frontend.md)). Search terms only, never shortcodes - they rank in `matchShortcodes` and never expand. |
| [scripts/](../scripts/) | `launch-signal.ps1` (relaunch Signal w/ debug port, tray), `autostart.ps1` + `install-autostart.ps1` (login plumbing), `reboot.mjs` (free port 7700 and restart -- `npm run reboot`; runs the server from *its own* checkout, so it starts a worktree's code when called inside one; `reboot.sh` is a one-line wrapper around it, see `CLAUDE.md` on `.sh` npm scripts), `gen-emoji-map.mjs` (regenerates the emoji map **and** the synonym tags after a Signal update - one script, two outputs, so they can't drift apart). |
