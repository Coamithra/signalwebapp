// Validation for the bodyRanges a client hands to a send or an edit. They go
// straight into Signal's send path, so anything malformed or out of bounds is
// dropped here rather than forwarded.

export const SEND_MAX_BODY_RANGES = 250;

// The character Signal puts in a body where a mention sits.
export const MENTION_PLACEHOLDER = '\uFFFC';

const ACI = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REPLACEMENT_MAX = 256;

// Two kinds are accepted, the same two Signal's own composer produces:
//   - formatting: { start, length, style }, style 1..5 = Signal's BodyRange.Style
//     (parsed out of the composer's markdown-ish syntax in public/format.js);
//   - an @mention: { start, length: 1, mentionAci, replacementText }, covering
//     the one U+FFFC Signal expects in the body there (public/ui-logic.js
//     encodeMentions). replacementText is the name Signal falls back on before
//     it can resolve the ACI.
export function sanitizeBodyRanges(ranges, text) {
  if (!Array.isArray(ranges) || typeof text !== 'string') return [];
  const out = [];
  const mentionAt = new Set();
  for (const r of ranges) {
    if (out.length >= SEND_MAX_BODY_RANGES) break;
    if (!r) continue; // a junk entry drops itself, not every range after it
    const start = Number(r.start);
    const length = Number(r.length);
    if (!Number.isInteger(start) || !Number.isInteger(length)) continue;
    if (start < 0 || length < 1 || start + length > text.length) continue;
    if (r.mentionAci !== undefined) {
      if (typeof r.mentionAci !== 'string' || !ACI.test(r.mentionAci)) continue;
      if (length !== 1 || text[start] !== MENTION_PLACEHOLDER || mentionAt.has(start)) continue;
      mentionAt.add(start);
      const replacementText = typeof r.replacementText === 'string'
        ? r.replacementText.slice(0, REPLACEMENT_MAX) : '';
      out.push({ start, length, mentionAci: r.mentionAci.toLowerCase(), replacementText });
      continue;
    }
    const style = Number(r.style);
    if (!Number.isInteger(style) || style < 1 || style > 5) continue;
    out.push({ start, length, style });
  }
  return out;
}
