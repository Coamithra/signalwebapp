# Signal Web App — Background Research

The research behind the approach. How the code is built today is in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md); what each operation calls inside Signal is in [docs/signal-internals.md](docs/signal-internals.md).

## Concept

A web-based Signal client that piggybacks on Signal Desktop via the Chrome DevTools Protocol (CDP). Instead of reimplementing Signal's encryption protocol, we inject JavaScript into the running Electron app and call its internal functions directly.

## Why This Approach

- No need to reimplement Signal Protocol (X3DH, Double Ratchet, etc.)
- No client expiry issues — we ride on the real app, always up to date
- Signal Desktop is open source (AGPLv3) and already does all the heavy lifting
- The alternative (reimplementing the service layer from `ts/textsecure/`) is massive

## Tradeoffs

- Signal Desktop must be running in the background
- Internal APIs are undocumented and can break between versions
- This is a local/personal tool, not a hosted service (CDP is localhost only)
- Signal could disable remote debugging in a future Electron update

## Signal Desktop Internals

These live in the renderer's isolated execution context (see the trap in `CLAUDE.md`), reachable with `Runtime.evaluate` against that context's id.

| Object                          | Purpose                                      |
|---------------------------------|----------------------------------------------|
| `window.ConversationController` | List, find, and open conversations           |
| `window.reduxStore`             | Read full app state (contacts, messages, UI) |
| `window.reduxActions`           | Trigger actions (compose, react, delete, ...) |

## Reference: signal-bot

- Repo: https://github.com/mandatoryprogrammer/signal-bot
- Sends messages by injecting JS templates via `Runtime.evaluate()`
- Receives messages by setting `Debugger.setBreakpointByUrl()` on Signal's message handler, at hardcoded line numbers that break across Signal versions. This app subscribes to `reduxStore` instead, which survives Signal updates as long as the state shape does.

## Key Resources

- **Signal Desktop source**: https://github.com/signalapp/Signal-Desktop
  - Service layer: `ts/textsecure/` (~28 files)
  - Window types: `ts/window.d.ts`
  - Protobuf schemas: `protos/`
- **Signal protocol docs**: https://signal.org/docs/
- **CDP docs**: https://chromedevtools.github.io/devtools-protocol/
- **Signal server (open source)**: https://github.com/signalapp/Signal-Server
- **signal-cli REST API (alternative approach)**: https://github.com/bbernhard/signal-cli-rest-api
- **Third-party client list**: https://github.com/exquo/signal-soft

## Why Signal doesn't have an official web client

A Signal developer stated: "If we had a 'Signal Web', we could serve a malicious version of the app." Native apps are stored locally and harder to tamper with than code served from a web server each session. (Source: https://aboutsignal.com/blog/signal-web/)

## Alternative approaches considered

1. **signal-cli-rest-api backend** — Docker container wrapping Java CLI. Works but heavy, unaudited, Java dependency.
2. **Extract Signal Desktop's `ts/textsecure/` service layer** — use `@signalapp/libsignal-client` npm + adapted service code. Most "correct" but massive effort, and Signal expires unofficial clients every ~3 months.
3. **CDP bridge (chosen)** — ride on Signal Desktop. Least effort, always current, but requires the desktop app running.
