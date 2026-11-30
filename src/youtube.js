// YouTube link detection + transcript fetching, zero-dep (Node global fetch).
//
// There is no public transcript API, so this scrapes the watch page the same way
// the official player bootstraps: pull the `ytInitialPlayerResponse` JSON out of
// the HTML, find the caption tracks it lists, then fetch the chosen track's
// timedtext URL as `json3` and concatenate the segments.
//
// This is inherently fragile — YouTube can change the page shape or gate
// timedtext behind a token at any time. When the auto-TLDR feature stops
// producing summaries, this file is the thing to re-probe; nothing else in the
// app depends on YouTube's internals.
//
// YouTube has tightened this: on many networks the timedtext endpoint now
// returns an empty body to direct fetches (bot-gating). So if the HTTP path
// fails, fetchTranscript falls back to `yt-dlp` when it's installed — it keeps
// up with those changes and stays cheap (a transcript, not video frames). The
// fallback is optional: with no yt-dlp on PATH, the HTTP path is all there is.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// A desktop-Chrome UA + an accepted-consent cookie. Without the cookie, EU
// requests get the consent interstitial instead of the watch page; without a
// browser-ish UA, YouTube is more likely to serve a stripped/blocked variant.
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

// Extract the 11-char video id from any common YouTube URL shape
// (watch?v=, youtu.be/, shorts/, embed/, live/, music./m./-nocookie). Returns
// null for anything that isn't a YouTube video URL.
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

export function parseVideoId(input) {
  if (!input) return null;
  let u;
  try { u = new URL(input); } catch { return null; }
  const host = u.hostname.replace(/^www\./i, '').toLowerCase();
  let id = null;
  if (host === 'youtu.be') {
    id = u.pathname.slice(1).split('/')[0];
  } else if (host === 'youtube.com' || host.endsWith('.youtube.com') ||
             host === 'youtube-nocookie.com' || host.endsWith('.youtube-nocookie.com')) {
    if (u.pathname === '/watch') {
      id = u.searchParams.get('v');
    } else {
      const m = u.pathname.match(/^\/(?:shorts|embed|v|live)\/([^/?#]+)/);
      if (m) id = m[1];
    }
  }
  return id && VIDEO_ID_RE.test(id) ? id : null;
}

// Find every YouTube video link in a free-text message, in the order they
// appear. Returns an array of { url, videoId }. Scans every http(s) token so
// surrounding words, punctuation, and non-YouTube links don't get in the way.
//
// Deduped by videoId, not by url: the same video pasted twice (once as a
// youtu.be short link, once with a &t= timestamp) is one video and must not
// earn two summaries. The first url wins, since that's the one the reader sees
// first. `limit` bounds the result — the caller is asking a human which of
// these to summarize, and a list has to end somewhere.
export function findYouTubeUrls(text, limit = Infinity) {
  const out = [];
  if (typeof text !== 'string' || !text || limit < 1) return out;
  const seen = new Set();
  const re = /https?:\/\/[^\s<>"')]+/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    const url = m[0].replace(/[.,);!?]+$/, ''); // drop trailing sentence punctuation
    const videoId = parseVideoId(url);
    if (!videoId || seen.has(videoId)) continue;
    seen.add(videoId);
    out.push({ url, videoId });
    if (out.length >= limit) break;
  }
  return out;
}

// The first YouTube link, or null. A thin wrapper over the plural form — kept
// because most callers (the retry route, the defang tests) genuinely want one
// link, not a list.
export function findYouTubeUrl(text) {
  return findYouTubeUrls(text, 1)[0] ?? null;
}

// Walk an embedded JSON object literal starting at `marker` (e.g.
// "ytInitialPlayerResponse"), returning the raw `{...}` text. Brace-counts with
// string/escape awareness so braces inside string values don't end it early —
// far more robust than a greedy regex against minified page HTML.
function extractJsonObject(html, marker) {
  const at = html.indexOf(marker);
  if (at < 0) return null;
  const start = html.indexOf('{', at);
  if (start < 0) return null;
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < html.length; i++) {
    const ch = html[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return html.slice(start, i + 1);
  }
  return null;
}

// Flatten a YouTube `json3` timedtext document into flowing prose. Caption cues
// carry their own line breaks; collapsing whitespace gives the model clean input
// and doesn't waste tokens on layout. Shared by both fetch paths below.
function flattenJson3(tt) {
  let text = '';
  for (const ev of (Array.isArray(tt && tt.events) ? tt.events : [])) {
    if (!Array.isArray(ev.segs)) continue;
    for (const seg of ev.segs) if (seg && typeof seg.utf8 === 'string') text += seg.utf8;
  }
  return text.replace(/\s+/g, ' ').trim();
}

// Zero-dep path: scrape the watch page for caption tracks, then fetch the chosen
// track as json3. Throws a short Error on any failure. opts.lang is the
// preferred caption language prefix (default 'en'); manual captions are
// preferred over auto-generated (ASR) ones in that language.
async function fetchTranscriptHttp(videoId, opts) {
  const timeoutMs = opts.timeoutMs || 15000;
  const lang = opts.lang || 'en';

  const watchUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}&hl=en`;
  const res = await fetch(watchUrl, {
    headers: { 'user-agent': UA, 'accept-language': 'en-US,en;q=0.9', cookie: 'CONSENT=YES+1' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`watch-page ${res.status}`);
  const html = await res.text();

  const raw = extractJsonObject(html, 'ytInitialPlayerResponse');
  if (!raw) throw new Error('no-player-response');
  let pr;
  try { pr = JSON.parse(raw); } catch { throw new Error('player-response-parse'); }

  // A video can be private/removed/region-blocked — surface that rather than
  // silently reporting "no captions".
  const playable = pr?.playabilityStatus?.status;
  if (playable && playable !== 'OK') throw new Error(`not-playable:${playable}`);

  const title = pr?.videoDetails?.title || null;
  // Who published it. Free here (same object as the title). Note this path is
  // the bot-gated one, so in practice the oEmbed top-up in fetchTranscript is
  // what usually supplies title/author -- see fetchMeta.
  const author = pr?.videoDetails?.author || null;
  const tracks = pr?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
  if (!Array.isArray(tracks) || !tracks.length) throw new Error('no-captions');

  const inLang = (t) => (t.languageCode || '').toLowerCase().startsWith(lang);
  const track =
    tracks.find((t) => inLang(t) && t.kind !== 'asr') || // manual captions in the language
    tracks.find((t) => inLang(t)) ||                     // auto-generated in the language
    tracks.find((t) => t.kind !== 'asr') ||              // any manual captions
    tracks[0];                                           // anything
  if (!track || !track.baseUrl) throw new Error('no-track-url');

  const ttUrl = track.baseUrl + (track.baseUrl.includes('?') ? '&' : '?') + 'fmt=json3';
  const ttRes = await fetch(ttUrl, {
    headers: { 'user-agent': UA, 'accept-language': 'en-US,en;q=0.9' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!ttRes.ok) throw new Error(`timedtext ${ttRes.status}`);
  // YouTube now often answers 200 with an EMPTY body to bot-flagged requests;
  // treat that as a failure so the yt-dlp fallback gets a turn.
  const body = await ttRes.text();
  if (!body.trim()) throw new Error('timedtext-empty');
  let tt;
  try { tt = JSON.parse(body); } catch { throw new Error('timedtext-parse'); }

  const text = flattenJson3(tt);
  if (!text) throw new Error('empty-transcript');
  return { text, title, author, lang: track.languageCode || null, generated: track.kind === 'asr', source: 'http' };
}

// Regional variants worth asking for by name, per language. YouTube publishes
// manual captions under codes like `en-GB`, which the narrow request below would
// otherwise miss. Only `en` is filled in because that's the only language this
// app asks for; anything else just gets the bare code and `-orig`, and leans on
// the wide fallback. Guessing (`de-US`) would be worse than not guessing.
const DIALECTS = { en: ['en-US', 'en-GB'] };

// Floor on the budget left before starting another yt-dlp attempt. A cold spawn
// plus YouTube metadata extraction is a couple of seconds on its own.
const MIN_ATTEMPT_MS = 5000;

// The `--sub-langs` value for one attempt. `wide` picks the fallback form.
//
// Entries are yt-dlp *regexes*, matched full-string and CASE-INSENSITIVELY. The
// narrow form is deliberately all literals: the wide `en.*` we used to pass on
// every video matches 55 tracks on a typical upload — `en`, `en-orig`, and 53
// auto-TRANSLATED "English from <language>" variants (`en-sq`, `en-ar`,
// `en-zh-CN`, …). yt-dlp downloads every match, and ~55 timedtext requests earn
// a `HTTP Error 429: Too Many Requests` that can land on the one track we
// actually wanted. Note a regex would work here (`en(-orig)?` has no fan-out);
// literals are just clearer, and the one shape to avoid is a trailing `.*` —
// the case-insensitive match also rules out narrowing by case, since
// `en-[A-Z]{2}` catches `en-sq` too. Codes the video lacks are silently
// skipped, so listing extras costs nothing.
//
// The wide form is the old pattern, kept as a last resort so a foreign-language
// video can still reach a translated track. It only runs when the narrow one
// came back empty, which is either that foreign-language case (where the ~50
// translated tracks — and the 429 risk — are the whole point) or a video with no
// captions at all (where `en.*` matches nothing and yt-dlp exits straight away).
export function subLangsFor(lang, wide) {
  if (wide) return `${lang}.*,${lang}`;
  return [lang, `${lang}-orig`, ...(DIALECTS[lang] || [])].join(',');
}

// Choose which of yt-dlp's written subtitle files to read. It emits several
// variants — v.en.json3 (manual), v.en-orig.json3 (ASR original), v.en-sq.json3
// (machine-translated) — so take the exact language first, then the ASR
// original, and only then fall through to whatever else landed. That last
// resort matters: readdir order is filesystem-dependent, so picking the first
// file blindly can hand back a translated track while the real one sits next to
// it. Returns null when there's nothing usable.
export function pickSubFile(files, lang) {
  const json3s = files.filter((f) => f.endsWith('.json3'));
  return json3s.find((f) => f.endsWith(`.${lang}.json3`)) ||
         json3s.find((f) => f.endsWith(`.${lang}-orig.json3`)) ||
         json3s[0] || null;
}

// Run one yt-dlp attempt into a fresh temp dir; resolve to
// `{ text, code }` — text is '' when the attempt produced nothing usable, and
// code is yt-dlp's failure code (if any) purely so the caller can log why.
// Rejects for `yt-dlp-not-found` and `tmp-failed`: neither gets better by
// retrying with a different --sub-langs, so those abort the whole fallback.
function runYtDlp(videoId, lang, subLangs, timeoutMs) {
  return new Promise((resolve, reject) => {
    let dir;
    try { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-tldr-')); }
    catch { return reject(new Error('tmp-failed')); }
    const cleanup = () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} };
    // `-i` (--ignore-errors) is load-bearing: without it yt-dlp aborts at the
    // FIRST subtitle that fails and never requests the rest. YouTube routinely
    // 429s the `en` track of an ASR-only video (it is a machine translation of
    // `en-orig`) while serving `en-orig` itself fine, so a request listing `en`
    // first came back with nothing although a full transcript was one track away.
    const args = [
      '-q', '--no-warnings', '-i', '--skip-download',
      '--write-subs', '--write-auto-subs',
      '--sub-langs', subLangs,
      '--sub-format', 'json3',
      '-o', `${path.join(dir, 'v')}.%(ext)s`,
      `https://www.youtube.com/watch?v=${videoId}`,
    ];
    // No title here: --write-info-json is unreliable alongside the sub flags, and
    // the title is optional (the HTTP path supplies it, and the model gets the
    // full transcript anyway).
    execFile('yt-dlp', args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err) => {
      if (err && err.code === 'ENOENT') { cleanup(); return reject(new Error('yt-dlp-not-found')); }
      // A non-zero exit can still leave a usable sub file (a 429 on one track
      // doesn't undo the others, given `-i`), so ignore `err` and go by what landed.
      let files = [];
      try { files = fs.readdirSync(dir); } catch {}
      const subFile = pickSubFile(files, lang);
      let text = '';
      if (subFile) {
        try { text = flattenJson3(JSON.parse(fs.readFileSync(path.join(dir, subFile), 'utf8'))); } catch {}
      }
      cleanup();
      resolve({ text, code: err ? (err.code || 'error') : null });
    });
  });
}

// Robust fallback: shell out to yt-dlp (if installed) to write subtitles as
// json3, then reuse flattenJson3. yt-dlp keeps up with YouTube's anti-scraping
// changes (PO tokens, client rotation) so it succeeds where the direct HTTP
// path is bot-gated — at the cost of a process spawn. No shell, so cmd.exe never
// mangles the % in the output template on Windows; videoId is already validated
// to 11 safe chars upstream, so it's a safe argv element regardless.
//
// Two attempts at most (see subLangsFor): a narrow, literal request first, then
// the wide pattern only if that found nothing. `ytDlpTimeoutMs` is a budget
// shared across both, so the fallback never takes longer than a single attempt
// used to.
async function fetchViaYtDlp(videoId, opts) {
  const budgetMs = opts.ytDlpTimeoutMs || 45000;
  const lang = opts.lang || 'en';
  const startedAt = Date.now();
  let lastCode = null;
  for (const wide of [false, true]) {
    const leftMs = budgetMs - (Date.now() - startedAt);
    // Don't spawn into the dregs of the budget: a process certain to be killed
    // before it finishes just costs time and overwrites the more informative
    // failure code from the attempt that actually ran.
    if (leftMs < MIN_ATTEMPT_MS) break;
    const { text, code } = await runYtDlp(videoId, lang, subLangsFor(lang, wide), leftMs);
    // No title/author here for the same reason as the -o comment above:
    // --write-info-json is unreliable alongside the sub flags. The context pass
    // degrades to "no channel to research" rather than guessing one.
    if (text) return { text, title: null, author: null, lang: null, generated: null, source: 'yt-dlp' };
    lastCode = code;
  }
  throw new Error(lastCode ? `yt-dlp ${lastCode}` : 'yt-dlp-no-subs');
}

// Title and channel from YouTube's public oEmbed endpoint.
//
// The watch page carries all of this in `videoDetails`, but that page is exactly
// what gets bot-gated -- on a gated network EVERY transcript comes from the
// yt-dlp fallback, which writes subtitles and nothing else, so title and author
// are null for every single video. oEmbed is a separate, unauthenticated,
// ungated endpoint that answers with just the two fields we want.
//
// Best-effort by design: metadata is a nice-to-have (it sharpens the summary and
// is the only thing the auto-TLDR context pass can research a channel by), and
// never worth failing a transcript we already have.
//
// Exported because the multi-link picker labels each candidate with its real
// title before anything is summarized. That is the whole reason to reach for
// oEmbed rather than the transcript path: listing eight videos costs eight
// small HTTP calls and no `claude` runs at all.
export async function fetchMeta(videoId) {
  try {
    const url = 'https://www.youtube.com/oembed?format=json&url='
      + encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`);
    const res = await fetch(url, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(10000) });
    if (!res.ok) return {};
    const j = await res.json();
    return { title: j?.title || null, author: j?.author_name || null };
  } catch {
    return {};
  }
}

// A video's guaranteed thumbnail, as base64 for the send path.
//
// YouTube's watch page routinely advertises og:image = maxresdefault.jpg for
// videos that never got a maxres render — the URL 404s. Signal's link-preview
// grab fetches exactly that og:image, fails, and stores a title-only preview,
// so the chat card shows no thumbnail and looks like the preview wasn't picked
// up at all. hqdefault.jpg is the 480x360 render that exists for every video
// (it's what the site itself falls back to), so the send path fetches it here
// and hands it along for page-api to attach when Signal's own grab came back
// imageless. Best-effort: null on any failure — the card just stays bare.
export async function fetchThumbnail(videoId, opts = {}) {
  if (!VIDEO_ID_RE.test(String(videoId || ''))) return null;
  try {
    const res = await fetch(`https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`, {
      headers: { 'user-agent': UA },
      // Tight by default: this fetch sits in front of the send, and the image
      // is decoration — better a bare card than a slow message.
      signal: AbortSignal.timeout(opts.timeoutMs || 2000),
    });
    if (!res.ok) return null;
    // hqdefault is ~10–50 KB; anything past 1 MB isn't the thumbnail we asked
    // for. Checked on the header first so an oversized body isn't buffered.
    const MAX_BYTES = 1024 * 1024;
    if (Number(res.headers.get('content-length') || 0) > MAX_BYTES) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length || buf.length > MAX_BYTES) return null;
    // Always the 480x360 render, so no JPEG header parsing needed.
    return { base64: buf.toString('base64'), contentType: 'image/jpeg', width: 480, height: 360 };
  } catch {
    return null;
  }
}

// Fetch a video's transcript. Tries the zero-dep HTTP path first (fast, but
// increasingly bot-gated), then falls back to yt-dlp if it's installed. Resolves
// to { text, title, author, lang, generated, source } or throws a
// short Error the caller logs and treats as "no summary available". Pass
// opts.ytDlp = false to disable the external-binary fallback entirely (HTTP
// path only).
//
// Whichever path produced the transcript, any missing title/author is topped up
// from oEmbed -- see fetchMeta for why that is the common case, not the rare one.
export async function fetchTranscript(videoId, opts = {}) {
  const got = await fetchTranscriptText(videoId, opts);
  if (got.title && got.author) return got;
  const meta = await fetchMeta(videoId);
  return {
    ...got,
    title: got.title || meta.title || null,
    author: got.author || meta.author || null,
  };
}

async function fetchTranscriptText(videoId, opts = {}) {
  try {
    return await fetchTranscriptHttp(videoId, opts);
  } catch (httpErr) {
    if (opts.ytDlp === false) throw httpErr; // fallback disabled -> HTTP error is the result
    try {
      return await fetchViaYtDlp(videoId, opts);
    } catch (ytErr) {
      // Surface both causes. If yt-dlp simply isn't installed, the HTTP error is
      // the meaningful one; otherwise show both.
      throw new Error(ytErr.message === 'yt-dlp-not-found'
        ? `${httpErr.message} (yt-dlp not installed for fallback)`
        : `http:${httpErr.message}; ytdlp:${ytErr.message}`);
    }
  }
}
