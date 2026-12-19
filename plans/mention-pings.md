# @mentions in group chats

## Context

Reading mentions already works: `formatBody` in `src/page-api.js` splices `@Name` into the text. Sending one is impossible: there is no way to pick a member, and `sanitizeBodyRanges` drops any range that isn't a style. A real Signal mention is what pings the recipient (notification even when the group is muted, if they allow it), so plain `@Name` text is not enough.

Probed on Signal 8.39.3: a mention is `U+FFFC` in the body plus a range `{ start, length: 1, mentionAci, replacementText }` (straight from Signal's own composer code in the asar). `conv.getMembers()` returns member conversation models with `getAci()` and `getTitle()`. Redux conversations carry `unreadMentionsCount`.

## Design

- `src/page-api.js`: new `getMembers(id)` returning `[{ aci, title }]` for a group (minus me, sorted by title), `[]` otherwise. `formatBody` also returns the inlined mentions' positions in the final text (`{ start, length, isMe }`), surfaced as `mentions` on each message and quote. `formatConversation` adds `unreadMentionsCount`.
- `src/bridge.js` + `src/server.js`: `GET /api/conversations/:id/members`. `sanitizeBodyRanges` also admits mention ranges: `length` 1, the char at `start` is `U+FFFC`, `mentionAci` a UUID, `replacementText` a capped string. Applies to send, edit and send-gif.
- `public/ui-logic.js` (pure, tested):
  - `mentionQueryBefore(text, caret)`: an open `@que` at the caret (`@` at start or after whitespace/bracket, no whitespace in the query).
  - `matchMembers(query, members, limit)`: title prefix, then word prefix, then substring, accent- and case-insensitive.
  - `encodeMentions(text, bodyRanges, members)`: after `parseFormatting`, turns each `@<member title>` (longest title first, word boundaries on both sides) into `U+FFFC` plus a mention range and shifts the style ranges. Stateless, so an edit prefill (which shows `@Name`) re-encodes the mention for free, and so does a name typed out in full. Titles picked from the popup are listed first, so two members with the same name resolve to the one you picked.
- `public/app.js`: the shortcode popup is generalised to also show member suggestions on `@` in a group (same keyboard handling: arrows, Enter/Tab, Esc). Picking inserts `@Full Name `. Members are fetched when a group opens. `sendMessage`, `submitEdit` and `sendGif` send the encoded wire form; the optimistic echo keeps the readable text and highlights the mentions.
- `public/format.js`: `renderFormatted(text, bodyRanges, mentions)` walks mentions as ranges beside styles and links, rendered as `<span class="mention">`, with `mention-me` for mentions of you (stronger highlight).
- Conversation list: an `@` marker on the unread badge when `unreadMentionsCount > 0`.
- Docs: `docs/signal-internals.md` (sending mentions) and `docs/frontend.md` (the popup and rendering).

## Tests / verification

- Unit: `mentionQueryBefore`, `matchMembers`, `encodeMentions` (style shift, longest match, boundaries, emails not matched, duplicate names), `renderFormatted` with mentions, `sanitizeBodyRanges` mention cases (export it or test through a pure helper).
- Hands-on: popup and send in a group can't be tested in Note to Self (it's not a group, and a send would ping real people). Check the popup and echo in a group without sending, and the encode output in the console; a real send needs the user's OK and a group of their choosing.

## Out of scope

- Mentioning in 1:1 chats (Signal doesn't offer it).
- A "jump to unread mention" button.
