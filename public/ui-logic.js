// The DOM-free half of the frontend: decision logic lifted out of app.js so it
// can be unit-tested by `npm test` (node's runner, no jsdom, no dependency).
//
// Nothing here may touch a browser global — no `document`, no `window`, no
// `localStorage`, no `fetch`. Anything that needs one takes it as an argument
// (or, for storage, takes the raw string the caller read). app.js keeps the
// wiring; this file keeps the rules.

// ---------- avatars ----------
export const AVATAR_COLORS = [
  '#a84d4d', '#c46a2d', '#b89b2d', '#5e9e54', '#3f9c8f', '#3f7fae',
  '#4a6fd0', '#7059c4', '#9b53b8', '#b8527f', '#7a8a99', '#8a7250',
];

export function colorFor(id) {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return AVATAR_COLORS[h % AVATAR_COLORS.length];
}

export function initials(title) {
  const words = (title || '?').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return '?';
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return (words[0][0] + words[words.length - 1][0]).toUpperCase();
}

// ---------- conversation list ----------
export function previewText(conv) {
  if (conv.typing) return '…typing';
  if (conv.lastMessageDeleted) return 'This message was deleted';
  const t = conv.lastMessageText || '';
  return t || (conv.lastMessageStatus ? 'Attachment' : '');
}

// ---------- message menu ----------
// Which actions apply to a message. "Edit" is Signal's own edit path, so it's
// only for your own, still-live text messages; "Delete for everyone" only for
// your own (Signal's unsend); "Delete for me" (local) is always available.
// Tombstones/incoming get just the local delete. Returns action *names* —
// app.js maps them to labels and handlers, which is what keeps this testable.
//
// "Summarize in chat" leads when it applies at all, and is the one
// action that applies to messages you did NOT send — running the auto-TLDR
// pipeline over someone else's video is the whole reason it exists. It rides on
// `msg.youtube`, which the SERVER attaches (annotateYouTube in src/tldr.js), so
// the URL parser stays in one place instead of being shipped to the browser too.
// Once that video has a summary in this chat it becomes 'summarized', a disabled
// entry: an option that silently vanishes reads as a bug, where a greyed-out one
// answers the question the user was about to ask.
export function menuActionsFor(msg) {
  const actions = [];
  const isOut = msg.direction === 'outgoing';
  const hasText = !!(msg.text && msg.text.trim());
  // A tombstone has no body left to hold a link, so this is belt-and-braces —
  // but summarizing a message whose text is gone would be nonsense either way.
  if (msg.youtube && !msg.deletedForEveryone) {
    actions.push(msg.youtube.summarized ? 'summarized' : 'summarize');
  }
  // React and Reply are the everyday actions, so they lead the ordinary entries
  // (only the situational Summarize outranks them). Both apply to messages you
  // did not send; a tombstone gets neither — nothing left to quote or react to.
  if (canReactTo(msg)) actions.push('react');
  if (!msg.deletedForEveryone) actions.push('reply');
  if (isOut && hasText && !msg.deletedForEveryone && !msg.isViewOnce) actions.push('edit');
  if (isOut && !msg.deletedForEveryone) actions.push('deleteForEveryone');
  actions.push('deleteForMe');
  return actions;
}

// ---------- reactions ----------
// Signal's own canReact clause, minus the parts we can't see from a formatted
// message (blocked/terminated conversations never reach this UI): a tombstone
// can't be reacted to, and one of your own messages only once the send has
// actually reached someone — reacting to a message still in flight, or one that
// errored, is refused by Signal itself. Incoming is always fair game (view-once
// included, which Signal also allows). Needed in two places, the "⋯" menu entry
// and the now-clickable reaction pills, which is why it's its own function.
export function canReactTo(msg) {
  if (!msg || !msg.id || msg.direction === 'system') return false;
  if (msg.deletedForEveryone) return false;
  if (msg.direction === 'outgoing') return msg.status !== 'sending' && msg.status !== 'error';
  return true;
}

// The emoji you have already reacted with, or null. One per person per message,
// so the first match is the answer.
export function myReaction(msg) {
  const mine = (msg?.reactions || []).find((r) => r && r.fromMe && r.emoji);
  return mine ? mine.emoji : null;
}

// Reactions -> the pills under a bubble: one entry per distinct emoji, in first-
// seen order, carrying the deduped reactor names for the tooltip and whether
// yours is among them (which decides both the highlight and what a click does).
// Entries with no emoji are dropped defensively — page-api.js already filters
// the "removal in flight" tombstones that look like that, and neither layer
// should be the only one that does.
export function groupReactions(reactions) {
  const out = [];
  const byEmoji = new Map();
  for (const r of reactions || []) {
    if (!r || !r.emoji) continue;
    let group = byEmoji.get(r.emoji);
    if (!group) {
      group = { emoji: r.emoji, names: [], count: 0, mine: false };
      byEmoji.set(r.emoji, group);
      out.push(group);
    }
    group.count += 1;
    group.mine = group.mine || !!r.fromMe;
    const name = r.from || 'Unknown';
    if (!group.names.includes(name)) group.names.push(name);
  }
  return out;
}

// Signal's default quick-reaction row, for when the bridge hasn't told us the
// user's own (a status probe that failed, or an older Signal). Signal seeds the
// account record with exactly these six.
export const DEFAULT_REACTIONS = ['❤️', '👍', '👎', '😂', '😮', '😢'];

// The picker's quick row: the user's preferred emoji, deduped, with whatever
// they have already reacted with appended if it isn't in there — otherwise a
// reaction picked out of the search box could never be taken off again from the
// row that is supposed to toggle it.
export function reactionChoices(preferred, mine) {
  const list = (Array.isArray(preferred) ? preferred : []).filter((e) => typeof e === 'string' && e);
  const out = [];
  for (const emoji of list.length ? list : DEFAULT_REACTIONS) {
    if (!out.includes(emoji)) out.push(emoji);
  }
  if (mine && !out.includes(mine)) out.push(mine);
  return out;
}

// ---------- quoted replies ----------
// What the quote box says. Signal copies the replied-to message onto the reply,
// so this is all local data — no lookup of the original, which may be long gone.
//
// Returns { author, text, placeholder }. `placeholder: true` means the text is a
// *description* of the original (a photo, a deleted message) rather than its
// body, so the caller renders it dim/italic and WITHOUT the quote's bodyRanges —
// those offsets belong to the body that isn't being shown.
const QUOTE_KIND_LABEL = {
  image: 'Photo', video: 'Video', voice: 'Voice message', audio: 'Audio', file: 'Attachment',
};

export function quoteSummary(quote) {
  if (!quote) return null;
  const author = quote.isMe ? 'You' : (quote.authorTitle || 'Unknown');
  const described = (text) => ({ author, text, placeholder: true });
  // Checked before the text, which a quote carries either way: this flag means
  // the original was ALREADY gone when the reply arrived, so the copied text is
  // whatever the sender's client had and there is nothing here to scroll to.
  // (It says nothing about a message deleted *after* the reply landed — that
  // quote still shows its copied body, as Signal's own does.)
  if (quote.referencedMessageNotFound) return described('Original message not found');
  if (quote.isViewOnce) return described('View-once media');
  if (quote.isGiftBadge) return described('Gift badge');
  if (quote.text && quote.text.trim()) {
    return { author, text: quote.text, placeholder: false };
  }
  const att = quote.attachment;
  if (att) {
    // The file name is more use than "Attachment" for an actual file, but a
    // photo/video/voice note is better named by what it is (and Signal's own
    // quotes often carry an empty fileName for those anyway).
    const label = QUOTE_KIND_LABEL[att.kind] || 'Attachment';
    return described(att.kind === 'file' && att.fileName ? att.fileName : label);
  }
  return described('Message');
}

// Where a quote's original sits in the loaded message window, or -1. A quote
// identifies its original by the original's sent_at (quote.id) — that plus the
// author is how Signal matches it across clients — and formatMessage surfaces
// sent_at as `timestamp`, so the lookup is a timestamp match. `-1` covers both
// "not loaded yet" (the caller may load older and retry) and "nothing to jump
// to": a quote with no id, or one whose original was already gone when the
// reply arrived (referencedMessageNotFound), has no target anywhere in history.
// The author is the match's other half, checked as far as the data allows: a
// quote of our own message carries our ACI while our own rows carry no
// authorId at all, so isMe maps to direction there; otherwise the ids are
// compared only when both sides have one.
export function quoteTargetIndex(messages, quote) {
  if (!quote || !quote.id || quote.referencedMessageNotFound) return -1;
  const list = Array.isArray(messages) ? messages : [];
  return list.findIndex((m) => {
    if (!m || m.timestamp !== quote.id) return false;
    if (quote.isMe) return m.direction === 'outgoing';
    return !quote.authorId || !m.authorId || m.authorId === quote.authorId;
  });
}

// A send refused because the message being replied to can't be quoted. Those
// come back as our own fixed 'quote-*' tokens, and they are all terminal for
// THIS reply: Signal reloading empties messagesLookup down to the newest window,
// so a reply aimed at an older message dies here and would fail identically on
// every retry. So the caller drops the reply target as well as saying why —
// otherwise the user is left retrying a send that cannot succeed.
// -> a sentence, or null when the error isn't about the quote at all.
export function quoteSendFailure(error) {
  switch (error) {
    case 'quote-message-not-loaded':
    case 'quote-message-deleted':
      return 'That message can no longer be quoted — sent nothing. Try again to send it without the reply.';
    case 'quote-wrong-conversation':
      return 'That message is in another chat — sent nothing.';
    case 'quote-no-author':
      return "That message has no sender Signal can quote — sent nothing. Try again to send it without the reply.";
    default:
      return null;
  }
}

// ---------- jumbomoji ----------
// A message that is *nothing but* emoji renders big and bubble-less, the way
// Signal Desktop (and Telegram) do it. The thresholds are Signal's own, read
// out of its bundle so the same message looks the same in both apps:
// getJumboEmojiCount() ignores whitespace, refuses any non-emoji character,
// and caps at 5 — beyond that it's an ordinary message.
export const JUMBO_MAX_EMOJI = 5;
const JUMBO_PX = { 1: 56, 2: 48, 3: 40, 4: 36, 5: 32 };

// Characters that are Extended_Pictographic but read as *typography*, not
// emoji, when written bare: © ® ™ ‼ ⁉. Without this, the message "™" would
// render at 56px. Their U+FE0F forms (™️) are real emoji and still match, via
// \p{RGI_Emoji} above them in the alternation.
const TEXT_SYMBOLS = '\\u00A9\\u00AE\\u2122\\u203C\\u2049';

// -> font-size in px for an emoji-only string, or null to render normally.
// `\p{RGI_Emoji}` (the `v` flag's set-of-strings property) is what makes this
// zero-dep and correct: it consumes a whole ZWJ family, flag, keycap or
// skin-toned emoji as ONE match, where a naive per-code-point scan would count
// 👨‍👩‍👧‍👦 as four. `\p{Extended_Pictographic}` is a second alternative only to
// catch the older bare forms RGI deliberately excludes (a `❤` with no U+FE0F,
// as some clients still send), minus the typographic ones above. A lone U+FE0F
// is skipped like whitespace: it survives copy-paste after RGI has already
// consumed the sequence it belonged to, and it isn't a glyph of its own.
export function jumbomojiSize(text) {
  if (typeof text !== 'string' || !text) return null;
  // Built per call: a /g/ regex carries `lastIndex` between calls.
  const token = new RegExp(`\\p{RGI_Emoji}|[\\p{Extended_Pictographic}--[${TEXT_SYMBOLS}]]|[\\s\\uFE0F]+`, 'gv');
  let pos = 0;
  let count = 0;
  let m;
  while ((m = token.exec(text))) {
    // A gap before this match is a character that is neither emoji nor space,
    // so the message is mixed text — bail rather than scan the rest.
    if (m.index !== pos) return null;
    pos = token.lastIndex;
    if (!/^[\s\uFE0F]/.test(m[0])) count++;
    if (count > JUMBO_MAX_EMOJI) return null;
  }
  if (pos !== text.length) return null; // trailing non-emoji
  return count ? JUMBO_PX[count] : null; // whitespace-only counts as nothing
}

// The veto, kept beside the sizing so both halves of the rule are testable and
// in one place. Signal refuses jumbomoji for a message carrying anything *other*
// than the emoji — media, a link preview, a quoted reply, or formatting ranges.
// bodyRanges matters most: a spoilered or monospaced emoji is an ordinary
// message in Signal, and blowing it up here would out-and-out break the spoiler.
export function jumboSizeFor(msg) {
  if (!msg) return null;
  if (msg.isViewOnce) return null;
  if ((msg.attachments || []).length) return null;
  if ((msg.preview || []).length) return null;
  if (msg.quote) return null; // a 👍 answering something is a reply, not a jumbomoji
  if ((msg.bodyRanges || []).length) return null;
  return jumbomojiSize(msg.text);
}

// ---------- link preview cards ----------

// Cheap "is there anything here worth previewing" gate, so the composer only
// asks Signal to warm a preview when the text actually holds a link. Signal
// does the real link-finding itself; this only avoids pointless round-trips.
// **https only**, matching Signal's own shouldPreviewHref (see docs/signal-internals.md): it
// never previews an http:// link or a scheme-less one, so warming for either
// would fetch nothing and leave the send waiting out its poll for a preview
// that can't arrive.
export function hasLink(text) {
  return typeof text === 'string' && /https:\/\/\S/i.test(text);
}

// The card's href comes off a received message, i.e. is attacker-controlled.
// Anything that isn't plain http(s) — javascript:, data:, vbscript:, a
// protocol-relative //evil.com — returns null and the card renders unclickable.
// Returns the url unchanged when it's safe, so the caller can use it directly.
export function safeHttpUrl(url) {
  if (typeof url !== 'string' || !url) return null;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null; // not absolute / not parseable -> never linkify
  }
  return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? url : null;
}

// Domain line at the top of the card. Stored previews carry no 'domain' field
// (only freshly-grabbed ones do), so it always comes from the url. Lowercased
// with 'www.' dropped, the way every other client shows it.
export function previewDomain(url) {
  try {
    return new URL(url).hostname.replace(/^www\./i, '').toLowerCase() || null;
  } catch {
    return null;
  }
}

// ---------- composer: pending attachments ----------
export function kindForType(ct) {
  if (/^image\//.test(ct)) return 'image';
  if (/^video\//.test(ct)) return 'video';
  if (/^audio\//.test(ct)) return 'audio';
  return 'file';
}

export function iconForKind(kind) {
  return kind === 'image' ? '🖼️' : kind === 'video' ? '🎬' : kind === 'audio' ? '🎵' : '📎';
}

// ---------- autoplaying short clips ----------
// Short motion in a thread should just play, the way it does in Signal itself.
// Over this many seconds it's a video you chose to watch, not a clip you glanced
// at, and it keeps its ordinary controls.
export const AUTOPLAY_MAX_SECONDS = 15;

// Should this attachment loop silently while it's on screen?
//
// Only a <video> can be driven: an animated image/gif is an <img> that the
// browser animates by itself with no API to start or stop it, so it is already
// "autoplaying" and there is nothing here to decide — hence the kind check
// before anything else. (Everything the /gif picker sends is video/mp4, so it
// lands on this path, not that one.)
//
// `duration` only exists once 'loadedmetadata' has fired, and even then it can
// be NaN or Infinity for a length the browser can't work out. Both fall through
// to false — an unreadable duration degrades to today's play button, never to a
// clip that turns out to be twenty minutes long and loops forever.
export function shouldAutoplayClip(att, duration, reducedMotion) {
  if (reducedMotion) return false;              // the OS asked for less motion; honour it
  if (!att || att.kind !== 'video') return false;
  return Number.isFinite(duration) && duration > 0 && duration <= AUTOPLAY_MAX_SECONDS;
}

// The corner sound toggle on a playing clip. Autoplay is always muted, so this
// is the only way to hear a short video that does carry audio.
export function clipSoundIcon(muted) {
  return muted
    ? { glyph: '🔇', label: 'Unmute' }
    : { glyph: '🔊', label: 'Mute' };
}

// ---------- emoji pick frequency ----------
// Picks are counted so a hard-capped list of 8 stays useful: substring matching
// means ":up" has ~40 candidates, and the ones you actually use should be in
// them. Per-browser and best-effort — localStorage can be full, disabled, or
// hand-edited, so every read is defensive and every write can fail silently.
//
// Counts are keyed by the EMOJI, not by the shortcode that produced it: one
// glyph answers to several names (:hankey:/:poop:/:shit:) plus its synonyms,
// and the row a match is listed under changes with the query, so name-keyed
// picks would split across spellings and never accumulate.
//
// Counts DECAY: every EMOJI_FREQ_HALFLIFE picks, every score is halved. A
// phase you go through fades out on its own over the next couple of hundred
// picks instead of ranking forever, while something you still use keeps
// re-earning its place. Scores are fractional after a decay — that's fine,
// they're only ever compared to each other.
export const EMOJI_FREQ_MAX = 200;       // bounded: this is a ranking hint, not a history
export const EMOJI_FREQ_HALFLIFE = 60;   // picks between halvings
export const EMOJI_FREQ_FLOOR = 0.05;    // decayed below this -> forgotten entirely

// Raw stored JSON (or null/'' when there's nothing stored) -> the frequency
// state. Takes the string rather than reading storage itself, so this stays
// browser-free; anything malformed — bad JSON, an array, a hand-edited value —
// degrades to the empty state rather than throwing at the caller.
//
// `emojiForName` (optional) migrates counts written before the switch to
// emoji keys: any key it resolves is re-keyed to that emoji, summing the ones
// that collide (:hankey: 3 + :poop: 2 -> 💩 5). It needs no version flag and is
// safe to re-run — no emoji is itself a shortcode, so a migrated key never
// resolves a second time. Keys it can't resolve (already-emoji ones, and any
// stale hand-edited name) are left alone; they rank nothing and age out through
// the usual decay. `migrated` says whether anything actually moved, so the
// caller can write the converted state back once instead of every load.
// -> { counts: {emoji: score}, picks: number-since-last-decay, migrated }
export function parseEmojiFreq(rawJson, emojiForName) {
  try {
    const raw = JSON.parse(rawJson || '{}');
    const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw.counts : null;
    const counts = Object.create(null);
    let migrated = false;
    if (src && typeof src === 'object' && !Array.isArray(src)) {
      for (const [k, v] of Object.entries(src)) {
        if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) continue;
        const resolved = emojiForName ? emojiForName(k) : undefined;
        // A non-string means the lookup walked its prototype chain rather than
        // resolving a shortcode ("toString" -> a function); key on the original.
        const emoji = typeof resolved === 'string' && resolved ? resolved : undefined;
        const key = emoji || k;
        if (emoji) migrated = true;
        counts[key] = (counts[key] || 0) + v;
      }
    }
    const picks = Number.isFinite(raw?.picks) && raw.picks >= 0 ? raw.picks : 0;
    return { counts, picks, migrated };
  } catch { return { counts: Object.create(null), picks: 0, migrated: false }; }
}

// Record a pick: bump the emoji, decay everything on the halflife boundary, and
// return the snapshot to persist (capped to the top EMOJI_FREQ_MAX).
//
// Split responsibility, so read this before adding a caller: `freq.counts` IS
// mutated in place — it's the live ranking the popup reads, so a new score has
// to show up without a reload — but `freq.picks` is NOT. The new pick count
// comes back on the snapshot only, and a caller that wants the decay to keep
// advancing within a session has to write it back itself.
export function nextEmojiFreq(freq, emoji) {
  const counts = freq.counts;
  counts[emoji] = (counts[emoji] || 0) + 1;

  let picks = freq.picks + 1;
  if (picks >= EMOJI_FREQ_HALFLIFE) {
    picks = 0;
    for (const k of Object.keys(counts)) {
      const decayed = counts[k] / 2;
      if (decayed < EMOJI_FREQ_FLOOR) delete counts[k]; else counts[k] = decayed;
    }
  }

  const kept = Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, EMOJI_FREQ_MAX);
  // Null-prototype like parseEmojiFreq's, so the two halves of this state agree:
  // a stored "toString" key stays an inert score either way.
  return { picks, counts: Object.assign(Object.create(null), Object.fromEntries(kept)) };
}

// ---------- GIF picker ----------
// "/gif [query]" in the composer opens the picker instead of sending.
// -> the (possibly empty) query, or null when the text isn't the command.
export function parseGifCommand(value) {
  const m = /^\s*\/gif\b[ \t]*(.*)$/i.exec(value);
  return m ? m[1].trim() : null;
}

// ---------- auto-TLDR status map ----------
// Bound the per-conversation status Map. Entries normally clear on
// 'done'/dismiss, but a 'failed' left in a background chat lingers until it's
// reopened and dismissed, so cap defensively: FIFO-evict the oldest entry that
// isn't the chat currently on screen.
export function evictOldestTldr(map, cap, keepKey) {
  if (map.size <= cap) return;
  for (const oldest of map.keys()) {
    if (oldest === keepKey) continue;
    map.delete(oldest);
    break;
  }
}

// Friendly text for the error tokens the retry / summarize / choose endpoints
// can return, so the bubble never shows a raw enum like "not-configured".
// `already-summarized` and `in-progress` are only reachable from the message
// menu's "Summarize in chat", the one entry point gated on a video having been
// summarized already; `no-pending` only from the multi-link picker.
export function retryErrorReason(msg) {
  if (msg === 'not-configured') return 'auto-TLDR is not configured';
  if (msg === 'bad-url') return 'not a recognized YouTube link';
  if (msg === 'already-summarized') return 'that video already has a TLDR in this chat';
  if (msg === 'in-progress') return 'that video is already being summarized';
  // The picker's question was already answered, or aged out of the server's
  // memory.
  if (msg === 'no-pending') return 'that question has already been answered';
  return msg || 'retry failed';
}

// What the thread menu says under the auto-TLDR toggle.
//
// Returns either `{ note }` (all well) or a `{ before, code, after }` hint, the
// one `<code>` span being the setting's name. The server only ever reports the
// two tokens it derived from its own error tags ('no-key' / 'auth'); app.js
// adds 'unreachable' when the menu could not ask at all, which must not read as
// a missing key on a perfectly configured install. Anything else falls back to
// the missing-key hint, the one thing a fresh install lacks.
export function tldrHint(data) {
  if (data && data.configured) {
    return { note: 'YouTube links you post here get a short auto-summary.' };
  }
  if (data && data.reason === 'unreachable') {
    return { note: 'Could not load the auto-TLDR status.' };
  }
  if (data && data.reason === 'auth') {
    return { before: 'The Claude API rejected ', code: 'ANTHROPIC_API_KEY', after: '.' };
  }
  return { before: 'Needs ', code: 'ANTHROPIC_API_KEY', after: ' set on the server (e.g. in .env).' };
}

// What the status bubble shows for a pipeline stage: the label, a tone, and
// which buttons it gets. app.js only paints this -- `tone` alone drives both
// the glyph and the bubble class there ('work' = spinner, 'warn' = the danger
// look with an icon, 'info' = the quieter no-glyph notice), so adding a stage
// means touching this function, not the renderer.
//
// 'done' only reaches this with a reason attached -- it means the TLDR was SENT
// but its "For context" block was lost to a failure (a clean done clears the
// bubble before anything is rendered). It gets dismiss but never Retry: the
// summary is already in the chat, and a retry would send a whole duplicate.
//
// `extra` carries the stage's own payload: `links`/`skipped` for the picker, and
// `progress` ({index,total}) for a link the user picked out of a multi-link
// message. The progress suffix is appended to every label rather than handled
// per stage -- with one bubble per conversation, "(2 of 3)" is the only thing
// distinguishing the second link's failure from the first one's.
export function tldrBubble(stage, reason, extra = {}) {
  const b = bubbleFor(stage, reason, extra);
  const p = extra && extra.progress;
  if (p && p.total > 1) b.label = `${b.label} (${p.index} of ${p.total})`;
  return b;
}

function bubbleFor(stage, reason, extra) {
  if (stage === 'choose') {
    // The only stage that asks a question rather than reporting. No Retry (there
    // is no single link in flight yet) and no spinner: nothing is running, and
    // nothing will until the user answers.
    return {
      label: pickerLabel(extra.links, extra.skipped),
      tone: 'info', retry: false, dismiss: true, picker: true,
    };
  }
  if (stage === 'done') {
    return {
      label: `Sent without its "For context" block: ${reason || 'research failed'}`,
      tone: 'info', retry: false, dismiss: true,
    };
  }
  if (stage === 'failed') {
    // A run the user started by hand (the message menu's "Summarize in chat",
    // or a Retry click) was not "Auto"-anything, and they are looking right at
    // the thing they clicked — so the manual origin gets a neutral label. The
    // origin lives on the frontend's per-conversation status (set by startTldr,
    // preserved across SSE repaints); the server's stage events don't carry it.
    const label = extra && extra.origin === 'manual' ? "Couldn't summarize" : 'Auto-TLDR failed';
    return {
      label: `${label}${reason ? `: ${reason}` : ''}`,
      tone: 'warn', retry: true, dismiss: true,
    };
  }
  if (stage === 'refused') {
    // The server declined to start a run at all — that video already has a TLDR
    // here, or one is in flight. NOT 'failed': that stage always offers Retry,
    // and Retry posts to the deliberately ungated /tldr/retry, so one more click
    // would send the very duplicate the refusal just prevented.
    return {
      label: `Not summarized: ${reason || 'already done'}`,
      tone: 'info', retry: false, dismiss: true,
    };
  }
  const label =
    stage === 'fetching' ? 'Fetching transcript…'
    : stage === 'summarizing' ? 'Summarizing…'
    : stage === 'researching' ? 'Researching the channel…'
    : stage === 'retrying' ? `Retrying${reason ? ` (${reason})` : ''}…`
    : 'Working…';
  return { label, tone: 'work', retry: false, dismiss: false };
}

// The picker's question line. `links` are the candidates listed and `skipped`
// the ones past the server's cap -- said out loud, because a link dropped in
// silence is the whole bug this feature exists to fix.
export function pickerLabel(links, skipped) {
  const n = Array.isArray(links) ? links.length : 0;
  const extra = skipped > 0 ? skipped : 0;
  // The count is the REAL total, not the listed subset: "8 links (2 more were
  // not listed)" reads as a contradiction, and the whole point of saying
  // anything is that the reader learns nothing was quietly dropped.
  const head = `Which of these ${n + extra} YouTube links should I summarize?`;
  return extra ? `${head} Only the first ${n} are listed.` : head;
}

// ---------- other servers on the same Signal ----------

// The status dot's warning when another Signal Web App server (another
// checkout's `npm start`) is bridged to the same Signal Desktop, or '' when
// none is. rivals is /api/status's list; an entry with takesEvents is an older
// checkout's server, which drains realtime events this one never sees.
export function rivalNotice(rivals) {
  if (!Array.isArray(rivals) || !rivals.length) return '';
  const names = rivals.map((r) => (r.id === 'unstamped'
    ? 'one from an older checkout'
    : `${r.checkout || 'an unknown checkout'} on port ${r.port ?? '?'}`));
  const lead = rivals.length > 1 ? 'Other Signal Web App servers are' : 'Another Signal Web App server is';
  return `${lead} bridged to this Signal: ${names.join('; ')}. ` +
    (rivals.some((r) => r.takesEvents)
      ? 'The older checkout\'s server takes some live updates away from this tab; stop it.'
      : 'Calls from each keep working, but stop the others before testing page-api changes.');
}

// ---------- @mentions ----------
// Signal stores a mention as one U+FFFC in the body plus a bodyRange
// { start, length: 1, mentionAci, replacementText } (shape read out of Signal's
// own composer). The composer here is a plain textarea, so a mention is just
// the text "@Full Name" while you type, and encodeMentions turns each one that
// names a member of the group into the real thing at send time. Being
// stateless is the point: the edit prefill (which shows "@Name", inlined by
// page-api.js formatBody) re-encodes for free, and so does a name typed in
// full without the popup.

export const MENTION_PLACEHOLDER = '\uFFFC';
const MENTION_QUERY_MAX = 40;

const MONOSPACE = 5; // Signal's BodyRange.Style (format.js STYLE.MONOSPACE)

const isNameChar = (c) => c !== undefined && /[\p{L}\p{N}\p{M}_]/u.test(c);
// Whether an "@" at i can start a mention: at the start of the text or after
// whitespace or an opening bracket/quote. Anything else is an email address or
// a URL path ("youtube.com/@Mark"), which must go out untouched.
const mentionCanStartAt = (text, i) => i === 0 || /[\s([{"'“‘]/u.test(text[i - 1]);
const sameName = (a, b) => a.length === b.length
  && a.localeCompare(b, undefined, { sensitivity: 'accent' }) === 0;
// Case- and accent-blind, for matching what you typed against a name.
const fold = (s) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

// The open "@que" the caret sits at the end of, or null. The "@" must start the
// text or follow whitespace or an opening bracket/quote, so an email address
// never opens the popup. The query may hold spaces ("@Mark Ne" narrowing to
// Mark Nevill); the caller closes the popup once nothing matches any more.
export function mentionQueryBefore(text, caret) {
  const before = text.slice(0, caret);
  const m = new RegExp(`@((?![\\s@])[^@\\n]{0,${MENTION_QUERY_MAX - 1}})?$`, 'u').exec(before);
  if (!m) return null;
  if (!mentionCanStartAt(before, m.index)) return null;
  const query = m[1] || '';
  // A space just typed ends the run until the next letter: that is what stops
  // the popup reopening on "@Mark Nevill " right after a pick.
  if (/\s$/u.test(query)) return null;
  return { query, start: m.index };
}

// Members whose name fits the query, best first: the name starts with it, then
// a later word does, then it appears anywhere. Alphabetical within a tier.
// members: [{ aci, title }].
export function matchMembers(query, members, limit = 8) {
  const q = fold(query || '');
  const scored = [];
  const seen = new Set();
  for (const m of members || []) {
    if (!m || !m.aci || !m.title || seen.has(m.aci)) continue;
    const t = fold(m.title);
    let tier;
    if (t.startsWith(q)) tier = 0;
    else if (t.includes(' ' + q)) tier = 1;
    else if (t.includes(q)) tier = 2;
    else continue;
    seen.add(m.aci);
    scored.push({ m, tier });
  }
  scored.sort((a, b) => a.tier - b.tier || a.m.title.localeCompare(b.m.title));
  return scored.slice(0, limit).map((s) => s.m);
}

// Readable composer text (already through parseFormatting) -> what Signal
// stores. Every "@<member name>" becomes U+FFFC plus a mention range, and the
// style ranges are moved to the shorter text. Longest name first, so "@Ann Lee"
// isn't taken as "@Ann" + " Lee"; the name must end at a word boundary and the
// "@" must start a word (not an email address or a URL path). When two members share a name the
// first in `members` wins, which is why the caller lists the ones picked from
// the popup first. Nothing is mentioned inside a monospace span: code is quoted
// text, not a ping.
//
// Returns { text, bodyRanges } for the wire plus `mentions`, where each one sits
// in the readable text, for the optimistic echo.
export function encodeMentions(text, bodyRanges, members) {
  const ranges = bodyRanges || [];
  const byTitle = new Map();
  for (const m of members || []) {
    if (m && m.aci && m.title && !byTitle.has(m.title)) byTitle.set(m.title, m);
  }
  if (!byTitle.size || !text.includes('@')) return { text, bodyRanges: ranges, mentions: [] };
  const titles = [...byTitle.keys()].sort((a, b) => b.length - a.length);
  const inCode = (i) => ranges.some((r) => r.style === MONOSPACE && r.start <= i && i < r.start + r.length);

  const found = [];
  for (let i = text.indexOf('@'); i !== -1; i = text.indexOf('@', i + 1)) {
    if (!mentionCanStartAt(text, i) || inCode(i)) continue;
    const title = titles.find((t) => sameName(text.substr(i + 1, t.length), t) && !isNameChar(text[i + 1 + t.length]));
    if (!title) continue;
    found.push({ start: i, end: i + 1 + title.length, member: byTitle.get(title) });
    i += title.length; // the loop's +1 steps past the last char of the name
  }
  if (!found.length) return { text, bodyRanges: ranges, mentions: [] };

  // Old offset -> new. Each mention before `pos` shrank to one char; a position
  // strictly inside one lands on its placeholder (before it for a range's
  // start, after it for its end), so a style that covered part of the name
  // still covers the mention.
  const map = (pos, isEnd) => {
    let shift = 0;
    for (const f of found) {
      if (f.end <= pos) shift += f.end - f.start - 1;
      else if (f.start < pos) return f.start - shift + (isEnd ? 1 : 0);
      else break;
    }
    return pos - shift;
  };

  let out = '';
  let at = 0;
  for (const f of found) {
    out += text.slice(at, f.start) + MENTION_PLACEHOLDER;
    at = f.end;
  }
  out += text.slice(at);

  const wire = [];
  for (const r of ranges) {
    const start = map(r.start, false);
    const end = map(r.start + r.length, true);
    if (end > start) wire.push({ ...r, start, length: end - start });
  }
  for (const f of found) {
    wire.push({ start: map(f.start, false), length: 1, mentionAci: f.member.aci, replacementText: f.member.title });
  }
  wire.sort((a, b) => a.start - b.start || b.length - a.length);
  return {
    text: out,
    bodyRanges: wire,
    mentions: found.map((f) => ({ start: f.start, length: f.end - f.start, isMe: false })),
  };
}

// ---------- held sends (changed safety number) ----------
// What the banner says about the sends Signal is holding, or '' for none.
// pending: [{ conversationId, title, contacts: [{ serviceId, title }] }] as
// /api/verification returns it. Contacts are listed once even when they hold
// up several chats (a group and the 1:1 with the same person).
export function verificationNotice(pending) {
  if (!Array.isArray(pending) || !pending.length) return '';
  const list = (names) => (names.length <= 1 ? names.join('')
    : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`);
  const people = [];
  const seen = new Set();
  for (const p of pending) {
    for (const c of (p && p.contacts) || []) {
      if (!c || seen.has(c.serviceId)) continue;
      seen.add(c.serviceId);
      people.push(c.title || 'Unknown');
    }
  }
  const chats = pending.map((p) => (p && p.title) || 'Unknown');
  const who = people.length ? list(people) : 'someone in this chat';
  const numbers = people.length > 1 ? 'Safety numbers changed' : 'Safety number changed';
  return `${numbers} for ${who}. Signal is holding your messages to ${list(chats)} until you choose.`;
}
