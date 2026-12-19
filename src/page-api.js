// This module exports a single string of JavaScript that is injected into
// Signal Desktop's *isolated* execution context via CDP `Runtime.evaluate`.
//
// Inside that context it has direct access to Signal's internals:
//   window.reduxStore            - full app state (conversations, messages, ...)
//   window.ConversationController - conversation model registry (.get(id), .getAll())
//   conversation.enqueueMessageForSend(...) - the real send path
//   conversation.loadNewestMessages(...)    - loads history into redux (non-disruptive)
//
// The script installs `window.__sb` (our RPC surface) and a redux subscriber
// that coalesces change events into `window.__sbQueue`, which the Node server
// drains a few times a second and forwards to the browser via SSE. The helpers
// at the bottom wrap it for several servers sharing one Signal.
//
// It is idempotent and self-healing: re-running it (e.g. after Signal reloads
// and spins up a fresh isolated context) is a no-op if already installed.

export const INSTALL_SCRIPT = `(function () {
  if (!window.reduxStore || !window.ConversationController) return 'not-ready';
  // Always (re)define window.__sb below so a server restart hot-swaps the API
  // code. The redux subscriber + queue are installed once (guarded further down).
  window.__sbQueue = window.__sbQueue || [];

  function pushEvent(e) {
    try {
      var q = window.__sbQueue;
      q.push(e);
      if (q.length > 2000) q.splice(0, 1000); // bound memory if server stalls
    } catch (_) {}
  }

  function safeTitle(c) {
    return (c && (c.title || c.profileName || c.name || c.e164 || c.username)) || 'Unknown';
  }

  function formatConversation(c) {
    var lm = c.lastMessage || null;
    return {
      id: c.id,
      type: c.type,
      title: safeTitle(c),
      isMe: !!c.isMe,
      e164: c.e164 || null,
      color: c.color || null,
      lastMessageText: lm ? (lm.text || '') : '',
      lastMessageStatus: lm ? (lm.status || null) : null,
      lastMessageDeleted: lm ? !!lm.deletedForEveryone : false,
      timestamp: c.lastMessageReceivedAtMs || c.timestamp || c.activeAt || 0,
      unreadCount: c.unreadCount || 0,
      unreadMentionsCount: c.unreadMentionsCount || 0,
      markedUnread: !!c.markedUnread,
      isPinned: !!c.isPinned,
      isArchived: !!c.isArchived,
      isBlocked: !!c.isBlocked,
      muted: c.muteExpiresAt ? (c.muteExpiresAt > Date.now()) : false,
      isGroup: c.type === 'group',
      typing: c.typingContactIdTimestamps ? Object.keys(c.typingContactIdTimestamps).length > 0 : false,
    };
  }

  // Resolve a serviceId (or conversation id) to who it is, and whether that's
  // the user themselves. 'isMe' is NOT an attribute on the conversation model —
  // probed: both conv.isMe and conv.get('isMe') are undefined — so it comes from
  // the redux-shaped copy (the same field formatConversation reads), with our own
  // conversation id as the fallback for a conversation redux hasn't got.
  function resolveAuthor(serviceIdOrId) {
    if (!serviceIdOrId) return null;
    try {
      var cc = window.ConversationController;
      var conv = cc.get(serviceIdOrId);
      if (!conv) return null;
      var redux = window.reduxStore.getState().conversations.conversationLookup[conv.id];
      var isMe = redux ? !!redux.isMe
        : (cc.getOurConversationId ? conv.id === cc.getOurConversationId() : false);
      return {
        title: conv.getTitle ? conv.getTitle() : safeTitle(conv.attributes),
        isMe: isMe,
      };
    } catch (_) { return null; }
  }

  function resolveAuthorTitle(serviceIdOrId) {
    var a = resolveAuthor(serviceIdOrId);
    return a ? a.title : null;
  }

  // Our own ACI, i.e. the authorAci to stamp on a quote of one of our own
  // messages. Null if Signal can't tell us (then the reply is refused rather
  // than sent with a quote nobody can attribute).
  function ourServiceId() {
    try {
      var me = window.ConversationController.getOurConversation();
      if (!me) return null;
      return (me.getServiceId ? me.getServiceId() : null) || me.get('serviceId') || null;
    } catch (_) { return null; }
  }

  // Signal keeps a message's text plain and describes everything else in a
  // parallel bodyRanges array. Two kinds live in there:
  //
  //   - @mentions: a placeholder char (U+FFFC) in the body plus a range carrying
  //     { start, length, mentionAci }. Read raw, the placeholder renders as a
  //     "[OBJ]"/tofu glyph, so we mirror Signal's renderer and splice "@Name"
  //     into the text.
  //   - formatting: { start, length, style } (BOLD=1 … MONOSPACE=5), referencing
  //     text that's really there. The frontend renders these (public/format.js).
  //
  // Splicing a mention changes the text length, which would leave every later
  // style range pointing at the wrong characters — so both are handled together:
  // walk the mentions right-to-left (so earlier splices don't shift the offsets
  // of later ones) and shift the style ranges by each splice's delta as we go.
  //
  // Where each "@Name" landed comes back too, as { start, length, isMe } over
  // the final text, so the frontend can highlight it (and highlight a mention of
  // the user harder). Recorded right-to-left, so every one recorded earlier sits
  // to the right of the current splice and moves by its delta.
  function formatBody(body, ranges) {
    var text = body || '';
    var styles = [];
    var mentions = [];
    if (Array.isArray(ranges)) {
      for (var i = 0; i < ranges.length; i++) {
        var r = ranges[i];
        if (!r || typeof r.start !== 'number') continue;
        if (r.mentionAci || r.mentionUuid) mentions.push(r);
        else if (typeof r.style === 'number' && typeof r.length === 'number') {
          styles.push({ start: r.start, length: r.length, style: r.style });
        }
      }
    }
    mentions.sort(function (a, b) { return b.start - a.start; });

    var spans = [];
    for (var m = 0; m < mentions.length; m++) {
      var mr = mentions[m];
      var who = resolveAuthor(mr.mentionAci || mr.mentionUuid);
      var name = '@' + ((who && who.title) || mr.replacementText || 'Unknown');
      var len = typeof mr.length === 'number' ? mr.length : 1;
      var end = mr.start + len;
      if (mr.start < 0 || end > text.length) continue; // malformed: leave the text alone
      var delta = name.length - len;
      text = text.slice(0, mr.start) + name + text.slice(end);
      for (var k = 0; k < spans.length; k++) spans[k].start += delta;
      spans.push({ start: mr.start, length: name.length, isMe: !!(who && who.isMe) });

      for (var s = 0; s < styles.length; s++) {
        var st = styles[s];
        var stEnd = st.start + st.length;
        if (st.start >= end) st.start += delta;          // wholly after the mention
        else if (stEnd > mr.start) st.length += delta;   // covers it -> grows/shrinks with it
      }
    }

    // Clamp: a malformed range must never make the renderer slice past the end.
    styles = styles.filter(function (st) {
      if (st.start < 0) { st.length += st.start; st.start = 0; }
      if (st.start + st.length > text.length) st.length = text.length - st.start;
      return st.length > 0;
    });
    spans.reverse(); // left-to-right, the order a renderer walks them
    return { text: text, styles: styles, mentions: spans };
  }

  function describeAttachment(a) {
    var ct = (a && a.contentType) || '';
    var kind = 'file';
    if (/^image\\//.test(ct)) kind = 'image';
    else if (/^video\\//.test(ct)) kind = 'video';
    else if (/^audio\\//.test(ct)) kind = 'audio';
    if (a && a.flags === 1) kind = 'voice'; // VOICE_MESSAGE flag
    return {
      kind: kind, contentType: ct, fileName: a.fileName || null, size: a.size || null,
      width: a.width || null, height: a.height || null,
      pending: !!a.pending, error: !!a.error,
      hasThumbnail: !!(a.thumbnail && a.thumbnail.path),
    };
  }

  // Link preview ("postcard") metadata for a message. Bytes never ride along —
  // the image is an ordinary v2 encrypted attachment, fetched on demand through
  // getPreviewImage like any other. Signal's stored previews carry no 'domain'
  // (only freshly-grabbed ones do), so the frontend derives it from the url.
  function describePreview(p) {
    if (!p || !p.url) return null;
    var img = p.image;
    var hasImage = !!(img && img.path && ((img.version || 1) < 2 || img.localKey) && !img.pending);
    return {
      url: p.url,
      title: p.title || null,
      description: p.description || null,
      date: p.date || null,
      image: hasImage ? {
        contentType: img.contentType || '',
        width: img.width || null,
        height: img.height || null,
      } : null,
    };
  }

  // A quoted reply. Signal copies the message being replied to onto the reply
  // itself (rather than referencing it), so everything needed to draw the quote
  // box is right here even when the original is long since scrolled away — or
  // was deleted, which is what referencedMessageNotFound reports. 'id' is the
  // ORIGINAL's sent_at timestamp, not a message id: that (plus the author) is
  // how Signal identifies the quoted message across clients.
  //
  // The text goes through the same formatBody() as a real body, so a quote of a
  // message with @mentions or formatting is inlined and realigned identically.
  // The thumbnail is an ordinary v2 encrypted attachment hanging off the quote,
  // fetched on demand through getQuoteThumbnail like any other media.
  function describeQuote(q) {
    if (!q) return null;
    var a = Array.isArray(q.attachments) ? q.attachments[0] : null;
    var t = a ? a.thumbnail : null;
    var author = resolveAuthor(q.authorAci || q.author);
    var formatted = formatBody(q.text || '', q.bodyRanges);
    return {
      id: q.id || null,
      authorId: q.authorAci || q.author || null,
      authorTitle: author ? author.title : null,
      isMe: !!(author && author.isMe),
      text: formatted.text,
      bodyRanges: formatted.styles,
      mentions: formatted.mentions,
      attachment: a ? {
        kind: describeAttachment(a).kind,
        contentType: a.contentType || '',
        fileName: a.fileName || null,
        hasThumbnail: !!(t && t.path && ((t.version || 1) < 2 || t.localKey) && !t.pending),
      } : null,
      referencedMessageNotFound: !!q.referencedMessageNotFound,
      isViewOnce: !!q.isViewOnce,
      isGiftBadge: !!q.isGiftBadge,
    };
  }

  // Build the quote to hang on a reply we're about to send, out of the message
  // being replied to. enqueueMessageForSend stores whatever it's given STRAIGHT
  // onto the message (probed in Signal 8.23's bundle: the quote argument goes
  // into the attributes verbatim), so this has to be Signal's own stored shape
  // — the same one describeQuote reads back. (No backticks in this file: the
  // whole body is a template literal.)
  //
  // We build it rather than going through Signal's composer action
  // (reduxActions.composer.setQuoteByMessageId): probed against Note to Self,
  // that left composer.conversations[id] with no quotedMessage at all, i.e. it's
  // coupled to the conversation being open/selected in Signal's own window, the
  // same way processAttachments is (see docs/signal-internals.md).
  //
  // Signal's own makeQuote additionally copies the original attachment's
  // thumbnail into the quote, via conversation.getQuoteAttachment(attachments,
  // preview, sticker) — an instance method on the model (probed on 8.23; the
  // old window.Signal.Migrations namespace stays gone, this replaced it for our
  // purposes). It returns Signal's own quote-attachment shape, thumbnail
  // included (path + localKey + in-memory data), which enqueueMessageForSend
  // stores verbatim like the rest of the quote — so recipients get a real
  // preview instead of the attachment's type label. Best-effort: if the method
  // vanishes in a future Signal or throws, fall back to the thumbnail-less
  // shape this used to build rather than refusing the reply.
  async function buildQuote(conversationId, messageId) {
    var m = window.reduxStore.getState().conversations.messagesLookup[messageId];
    if (!m) return { error: 'quote-message-not-loaded' };
    if (m.conversationId && m.conversationId !== conversationId) return { error: 'quote-wrong-conversation' };
    if (m.deletedForEveryone) return { error: 'quote-message-deleted' };
    // Strictly the ACI: this one goes ON THE WIRE, where it is half of how the
    // recipient matches the quote to the original (the other half is the sent_at
    // in 'id'). formatMessage's authorId can fall back to the legacy 'source'
    // because it only ever picks an avatar colour; here an e164 in an aci field
    // would ship a quote nothing can match — better to refuse the reply.
    var authorAci = m.type === 'outgoing' ? ourServiceId() : m.sourceServiceId;
    if (!authorAci) return { error: 'quote-no-author' };
    var atts = [];
    var a = Array.isArray(m.attachments) ? m.attachments[0] : null;
    if (a) {
      try {
        var conv = window.ConversationController.get(conversationId);
        if (conv && typeof conv.getQuoteAttachment === 'function') {
          atts = await conv.getQuoteAttachment(m.attachments, m.preview, m.sticker);
        }
      } catch (e) { atts = []; }
      if (!Array.isArray(atts) || !atts.length) {
        atts = [{
          contentType: a.contentType || 'application/octet-stream',
          fileName: a.fileName || null,
        }];
      }
    }
    return {
      quote: {
        id: m.sent_at || m.timestamp,
        authorAci: authorAci,
        text: m.body || '',
        bodyRanges: Array.isArray(m.bodyRanges) ? m.bodyRanges : [],
        attachments: atts,
        isViewOnce: !!m.isViewOnce,
        isGiftBadge: !!m.isGiftBadge,
        referencedMessageNotFound: false,
      },
    };
  }

  // Largest attachment we will inline. Bigger files keep the chip — base64 over
  // CDP for a huge video would be slow and memory-heavy. (Separate from the
  // server's larger byte cache; this is just the per-fetch inline ceiling.)
  var MAX_INLINE_ATTACHMENT_BYTES = 25 * 1024 * 1024;

  // Build the renderer-only URL for an attachment. Signal registers an
  // 'attachment://' protocol that decrypts v2 (on-disk encrypted) attachments on
  // the fly given the per-file localKey; we just have to ask for it by 'key'.
  // (Confirmed by probing: 'attachment://v2/<path>?size=&key=&contentType='
  // returns the decrypted bytes with the right content-type. 'localKey=' 400s.)
  function attachmentUrl(a) {
    var v = a.version || 1;
    if (v >= 2) {
      var qs = 'size=' + (a.size || 0) + '&key=' + encodeURIComponent(a.localKey || '');
      if (a.contentType) qs += '&contentType=' + encodeURIComponent(a.contentType);
      return 'attachment://v2/' + a.path + '?' + qs;
    }
    // v1: legacy unencrypted-on-disk attachments. Best-effort.
    return 'attachment://v1/' + a.path + (a.contentType ? '?contentType=' + encodeURIComponent(a.contentType) : '');
  }

  // Decrypt-and-encode one stored attachment. Shared by getAttachment and
  // getPreviewImage: a link preview's hero image is the same kind of object in
  // the same on-disk format, so the guards and the size ceiling are the same.
  async function fetchDecrypted(a) {
    if (!a) return { ok: false, error: 'attachment-not-found' };
    if (a.pending) return { ok: false, error: 'pending' };
    if (!a.path) return { ok: false, error: 'no-path' };
    if ((a.version || 1) >= 2 && !a.localKey) return { ok: false, error: 'no-key' };
    if (a.size && a.size > MAX_INLINE_ATTACHMENT_BYTES) return { ok: false, error: 'too-large', size: a.size };
    var r = await fetch(attachmentUrl(a));
    if (!r.ok) return { ok: false, error: 'fetch-failed', status: r.status };
    var buf = await r.arrayBuffer();
    // Re-check against actual bytes: some attachments carry no size field,
    // which would otherwise bypass the inline cap above.
    if (buf.byteLength > MAX_INLINE_ATTACHMENT_BYTES) return { ok: false, error: 'too-large', size: buf.byteLength };
    return {
      ok: true,
      contentType: a.contentType || 'application/octet-stream',
      size: buf.byteLength,
      base64: b64FromArrayBuffer(buf),
    };
  }

  function b64FromArrayBuffer(buf) {
    var bytes = new Uint8Array(buf);
    var binary = '';
    var CHUNK = 0x8000; // chunk to avoid call-stack overflow on large buffers
    for (var i = 0; i < bytes.length; i += CHUNK) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
    }
    return btoa(binary);
  }

  // Decode a standard (padded) base64 string to bytes WITHOUT janking Signal's
  // UI thread. This runs in the renderer via CDP evaluate, so a slow synchronous
  // decode freezes the user's real Signal window. Current Signal (Chrome 140+)
  // has the native Uint8Array.fromBase64 — a single native call, ~30x faster than
  // a per-byte JS loop and with no intermediate binary string (also halving peak
  // transient memory for a big file). Older builds fall back to a chunked atob
  // that yields to the event loop between slices so renders aren't blocked (a
  // 25 MB attachment is ~33 MB of base64). We can't fetch() a data: URL to decode
  // natively off-thread — Signal's CSP blocks data: in connect-src (probed).
  // Input is the client's readAsDataURL output: standard alphabet, padded.
  async function base64ToBytes(b64) {
    if (typeof Uint8Array.fromBase64 === 'function') return Uint8Array.fromBase64(b64);
    // Fallback for pre-Chrome-140 Signal. Input is standard padded base64 (length
    // a multiple of 4); reject anything else so we fail like atob/native rather
    // than silently under-allocating from fractional length math below.
    if (b64.length % 4 !== 0) throw new Error('bad base64 length');
    var pad = b64.charCodeAt(b64.length - 1) === 61
      ? (b64.charCodeAt(b64.length - 2) === 61 ? 2 : 1) : 0; // 61 = '='
    var out = new Uint8Array((b64.length / 4) * 3 - pad);
    var SLICE = 0x10000 * 4; // 256K base64 chars (4-aligned) -> 192 KB of bytes
    var o = 0;
    for (var pos = 0; pos < b64.length; pos += SLICE) {
      var bin = atob(b64.slice(pos, pos + SLICE));
      for (var k = 0; k < bin.length; k++) out[o++] = bin.charCodeAt(k);
      // Yield to the event loop between slices so the UI can paint; no need on
      // the last/only slice.
      if (pos + SLICE < b64.length) await new Promise(function (r) { setTimeout(r, 0); });
    }
    return out;
  }

  // Write attachment bytes to Signal's attachments dir in its v2 at-rest format
  // and return the on-disk attachment fields enqueueMessageForSend expects.
  //
  // Signal 8.35 stopped accepting in-memory attachments: saveMessage asserts
  // "Attempting to save a message with binary attachment data", and the schema
  // step that used to move data to disk (v3, migrateDataToFileSystem) is now a
  // no-op. Signal's own composer writes each file to disk before sending, but
  // its writer is module-internal, unreachable from window. So this mirrors
  // Signal's encryptAttachmentV2 for local files: 64 random key bytes (AES key
  // then MAC key), plaintext zero-padded to Signal's size bucket, AES-256-CBC,
  // IV prepended, HMAC-SHA256 over IV+ciphertext appended; the file goes at
  // <2 hex>/<64 hex> under attachments.noindex. Signal decrypts it with
  // localKey + size (padding trimmed), the same as one it wrote itself.
  // The preload is not sandboxed, so process.getBuiltinModule reaches node:fs.
  // If this ever breaks after a Signal update, re-probe the format
  // (encryptAttachmentV2 / writeNewAttachmentData in the app.asar bundle).
  async function writeAttachmentToDisk(data) {
    if (typeof process === 'undefined' || typeof process.getBuiltinModule !== 'function') {
      throw new Error('attachment-write-unavailable');
    }
    var nodeCrypto = process.getBuiltinModule('node:crypto');
    var fsp = process.getBuiltinModule('node:fs/promises');
    var path = process.getBuiltinModule('node:path');
    var size = data.byteLength;
    var bucket = Math.max(541, Math.floor(Math.pow(1.05, Math.ceil(Math.log(size) / Math.log(1.05)))));
    var padded = new Uint8Array(Math.max(bucket, size));
    padded.set(data);
    var keys = nodeCrypto.randomBytes(64);
    var iv = nodeCrypto.randomBytes(16);
    var cipher = nodeCrypto.createCipheriv('aes-256-cbc', keys.subarray(0, 32), iv);
    var ciphertext = Buffer.concat([cipher.update(padded), cipher.final()]);
    var mac = nodeCrypto.createHmac('sha256', keys.subarray(32, 64)).update(iv).update(ciphertext).digest();
    var name = nodeCrypto.randomBytes(32).toString('hex');
    var rel = path.join(name.slice(0, 2), name);
    var abs = path.join(window.SignalContext.getPath('userData'), 'attachments.noindex', rel);
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    await fsp.writeFile(abs, Buffer.concat([iv, ciphertext, mac]));
    return {
      version: 2,
      path: rel,
      localKey: keys.toString('base64'),
      plaintextHash: nodeCrypto.createHash('sha256').update(data).digest('hex'),
      size: size,
    };
  }

  // Aggregate per-recipient send state into a single status for outgoing msgs.
  function computeOutgoingStatus(m) {
    if (Array.isArray(m.errors) && m.errors.length) return 'error';
    var map = m.sendStateByConversationId;
    if (!map) return m.status || 'sent';
    var rank = { Pending: 0, Sending: 0, Sent: 1, Delivered: 2, Read: 3, Viewed: 3, Failed: -1 };
    var best = null, anyFailed = false, allPending = true;
    for (var k in map) {
      var st = map[k] && map[k].status;
      if (st === 'Failed') anyFailed = true;
      if (st && st !== 'Pending' && st !== 'Sending') allPending = false;
      if (st && (best === null || rank[st] > rank[best])) best = st;
    }
    if (best === 'Read' || best === 'Viewed') return 'read';
    if (best === 'Delivered') return 'delivered';
    if (best === 'Sent') return 'sent';
    if (anyFailed) return 'error';
    return 'sending';
  }

  // ---- link previews, outgoing ----
  //
  // Signal's own composer fetches these; we drive the very same machinery rather
  // than scraping OG tags ourselves, so the fetch uses Signal's HTTP client,
  // its image downscaling, and its size/content-type limits.
  //
  // ⚠️ reduxStore.getState().linkPreviews is ONE GLOBAL SLOT, not per-composer.
  // If the user happens to be typing a link into Signal Desktop's own window at
  // the same moment we grab, whichever fires last wins and the other window
  // briefly shows the wrong preview. It self-heals on the next keystroke there,
  // and there is no per-conversation slot to use instead.

  // The user's "Generate link previews" privacy setting (Settings > Privacy).
  // With it off, Signal itself fetches nothing for a link the user types — so
  // neither do we. We never fetch a URL by any other route, so this setting is
  // the whole gate.
  function linkPreviewsEnabled() {
    var items = window.reduxStore.getState().items;
    return !!(items && items.linkPreviews);
  }

  function currentLinkPreview() {
    var s = window.reduxStore.getState().linkPreviews;
    return (s && s.linkPreview) || null;
  }

  // Does the body contain a link at all? Cheap gate, and the important one:
  // without it every ordinary text message would fire a grab and then sit out
  // the whole poll timeout waiting for a preview that was never coming.
  // Mirrors hasLink() in public/ui-logic.js -- https only, because that is all
  // Signal's own shouldPreviewHref accepts: an http:// link and a bare
  // 'example.com' both get no card, so polling for one only costs the send the
  // whole timeout (see docs/signal-internals.md).
  // Written with indexOf rather than a regex: this file is a template literal,
  // where a '/' inside a regex literal silently becomes a line comment.
  function bodyHasLink(body) {
    if (typeof body !== 'string') return false;
    return body.indexOf('https://') !== -1;
  }

  // Reduce a url to the part worth comparing: no scheme, no trailing slash.
  // Signal normalizes what it stores (it will happily hand back an http:// url
  // for a link the user typed without one), so comparing raw strings would miss
  // and leave us polling for a preview we already had.
  function urlKey(u) {
    var k = String(u || '');
    if (k.indexOf('https://') === 0) k = k.slice(8);
    else if (k.indexOf('http://') === 0) k = k.slice(7);
    while (k.length && k.charAt(k.length - 1) === '/') k = k.slice(0, -1);
    return k;
  }

  // Is this preview the one for a link in body? The slot is global and may
  // hold a leftover from a previous message (or from Signal's own composer), so
  // a preview is only used when its url actually appears in what we're sending.
  function previewMatchesBody(p, body) {
    if (!p || !p.url || typeof body !== 'string') return false;
    var key = urlKey(p.url);
    return key.length > 0 && body.indexOf(key) !== -1;
  }

  // A preview is only worth attaching once it has something to show. The slot is
  // populated before the image finishes downloading, so title-or-image is the
  // "ready enough" test.
  function previewUsable(p) {
    return !!(p && p.url && (p.title || p.image));
  }

  // Ask Signal to fetch a preview for whatever links are in text. Signal finds
  // the links itself (and applies its own rules about which are previewable), so
  // we hand it the raw composer text. Fire-and-forget: the result lands in the
  // global slot, which sendText reads at send time.
  function grabLinkPreview(text) {
    var lp = window.reduxActions.linkPreviews;
    if (!lp || !lp.debouncedMaybeGrabLinkPreview) return false;
    lp.debouncedMaybeGrabLinkPreview(text, 'Composer', { conversationId: null });
    return true;
  }

  // Resolve the preview to send with body, waiting only if we have to.
  // The composer warms the slot while the user types, so the usual path is the
  // first check and costs nothing; the poll is the fallback for a paste-and-send
  // that never gave warming a chance.
  async function resolveLinkPreview(body, timeoutMs) {
    if (!linkPreviewsEnabled()) return null;
    if (!bodyHasLink(body)) return null; // nothing to preview -> never poll
    var cur = currentLinkPreview();
    if (previewUsable(cur) && previewMatchesBody(cur, body)) return cur;
    if (!grabLinkPreview(body)) return null;
    var deadline = Date.now() + (typeof timeoutMs === 'number' ? timeoutMs : 5000);
    while (Date.now() < deadline) {
      await new Promise(function (r) { setTimeout(r, 150); });
      cur = currentLinkPreview();
      if (previewUsable(cur) && previewMatchesBody(cur, body)) return cur;
    }
    return null;
  }

  // Signal's grab stores a title-only preview when the page's og:image can't
  // be fetched — YouTube watch pages routinely advertise a maxresdefault.jpg
  // that 404s. For a YouTube link the server pre-fetches the video's
  // guaranteed hqdefault render and passes it in opts.fallbackImage; attach it
  // only when the grabbed preview is for that same video — the message may
  // hold several links and Signal previews whichever it chose, and a thumbnail
  // on the wrong card would be worse than none. Copied, never mutated: the
  // preview object belongs to the redux slot.
  //
  // An imageless preview here is a SETTLED failure, not an image still in
  // flight: sampling the slot through a grab (8.23) shows it go loading
  // placeholder (no title, no image) -> complete, with title and image landing
  // in one dispatch — so the fallback can never shadow a bigger image that was
  // about to arrive. The image shape matches what a grabbed preview carries
  // ({ data, size, contentType, width, height }; a probed real one adds only
  // derived fields like blurHash/plaintextHash). Like the grabbed image, it is
  // in memory until withImageOnDisk writes it out at send time.
  async function withFallbackImage(p, fb) {
    if (!fb || typeof fb.base64 !== 'string' || !fb.base64) return p;
    if (typeof fb.videoId !== 'string' || !fb.videoId) return p;
    if (typeof p.url !== 'string' || p.url.indexOf(fb.videoId) === -1) return p;
    try {
      var data = await base64ToBytes(fb.base64);
      return Object.assign({}, p, {
        image: {
          data: data,
          size: data.byteLength,
          contentType: fb.contentType || 'image/jpeg',
          width: fb.width,
          height: fb.height,
        },
      });
    } catch (_) {
      // The image is decoration on top of a nicety: a bad decode must cost the
      // thumbnail, never the card.
      return p;
    }
  }

  // The preview to send, with its image written to disk. The grabbed preview
  // (and withFallbackImage's) holds the thumbnail as in-memory bytes, and Signal
  // no longer uploads those: the send job throws "Attachment must be present on
  // disk" on every attempt, retries with backoff for about a day, and blocks
  // every later message to that chat behind it (Signal's conversation job queue
  // runs one job at a time). So the bytes go to disk the way sendMedia's do. If
  // that fails, the card goes without its image: never send an in-memory one.
  // Copied, never mutated: the preview object belongs to the redux slot.
  async function withImageOnDisk(p) {
    var img = p && p.image;
    if (!img || img.path) return p;
    var copy = Object.assign({}, p);
    delete copy.image;
    if (!img.data || typeof img.data.byteLength !== 'number' || !img.data.byteLength) return copy;
    try {
      var onDisk = await writeAttachmentToDisk(img.data);
      var image = {
        contentType: img.contentType || 'image/jpeg',
        version: onDisk.version,
        path: onDisk.path,
        localKey: onDisk.localKey,
        plaintextHash: onDisk.plaintextHash,
        size: onDisk.size,
        clientUuid: crypto.randomUUID(),
        pending: false,
      };
      if (img.width) image.width = img.width;
      if (img.height) image.height = img.height;
      if (img.blurHash) image.blurHash = img.blurHash;
      copy.image = image;
    } catch (_) {}
    return copy;
  }

  function formatMessage(m) {
    if (!m) return null;
    var direction = m.type === 'incoming' ? 'incoming'
                  : m.type === 'outgoing' ? 'outgoing'
                  : 'system';
    var authorTitle = direction === 'incoming'
      ? resolveAuthorTitle(m.sourceServiceId || m.source) : null;
    var attachments = Array.isArray(m.attachments) ? m.attachments.map(describeAttachment) : [];
    // Filtered, unlike attachments/preview above (nothing indexes into this).
    // A reaction being *removed* sits in here as an entry with NO emoji until
    // the send settles, alongside the one it retracts -- mapped raw that renders
    // as an empty pill. r.fromId is a conversationId rather than a serviceId,
    // which resolveAuthor takes either of -- and its isMe is exactly the "is this
    // one mine" the pills need, so there's no separate self-lookup here.
    var reactions = Array.isArray(m.reactions) ? m.reactions.filter(function (r) {
      return r && r.emoji;
    }).map(function (r) {
      var who = resolveAuthor(r.fromId);
      return { emoji: r.emoji, from: who ? who.title : null, fromMe: !!(who && who.isMe) };
    }) : [];
    var status = direction === 'outgoing' ? computeOutgoingStatus(m) : null;
    var formatted = formatBody(m.body || '', m.bodyRanges);
    // Mapped WITHOUT filtering, like attachments above: getPreviewImage indexes
    // into the raw m.preview, so dropping an entry here would point the card's
    // image request at the wrong one. A null entry renders as no card.
    var preview = Array.isArray(m.preview) ? m.preview.map(describePreview) : [];
    return {
      id: m.id,
      direction: direction,
      type: m.type,
      text: formatted.text,
      // Formatting only (mentions are already inlined into the text above), with
      // offsets realigned to it.
      bodyRanges: formatted.styles,
      // Where those inlined "@Name"s sit in text: [{ start, length, isMe }].
      mentions: formatted.mentions,
      authorTitle: authorTitle,
      authorId: m.sourceServiceId || m.source || null,
      timestamp: m.sent_at || m.timestamp || m.received_at_ms || 0,
      status: status,
      readStatus: m.readStatus,
      attachments: attachments,
      // Link preview "postcards". Signal only ever renders the first; we keep
      // the array so the shape matches what's stored.
      preview: preview,
      // The message this one replies to, copied onto it by Signal. Null for
      // everything that isn't a reply.
      quote: describeQuote(m.quote),
      reactions: reactions,
      deletedForEveryone: !!m.deletedForEveryone,
      isViewOnce: !!m.isViewOnce,
      isErased: !!m.isErased,
      hasError: Array.isArray(m.errors) && m.errors.length > 0,
      expireTimer: m.expireTimer || null,
      // Set once a message has been edited (Signal records an edit revision +
      // timestamp). Lets the UI show an "Edited" marker like Signal's own.
      edited: !!(m.editMessageTimestamp || (Array.isArray(m.editHistory) && m.editHistory.length > 1)),
    };
  }

  // Signal's messagesAdded action throws its messages away while Signal's own
  // window is on any tab but Chats (Calls, Stories, Settings): it logs
  // "messagesAdded: Not on chats tab" and dispatches nothing. Everything that
  // grows a loaded thread goes through it -- conversation.loadOlderMessages(),
  // an incoming message, a message just sent -- so with Signal parked on
  // Settings, "Load older" returned the same page forever and an open thread
  // stopped receiving. Signal's window has no thread on screen then, but ours
  // may, so on those tabs dispatch the reducer's own action instead. On Chats
  // the original runs untouched (it also plays the incoming-message sound).
  //
  // Signal's code reads window.reduxActions.conversations.messagesAdded at call
  // time, so replacing the property is enough. Signal assigns reduxActions
  // together with reduxStore, so it is there whenever this script gets past
  // the not-ready check. Re-wrapped from the original on every install, so a
  // server restart swaps in new wrapper code.
  function patchMessagesAdded() {
    try {
      var acts = window.reduxActions && window.reduxActions.conversations;
      if (!acts || typeof acts.messagesAdded !== 'function') return;
      var original = acts.messagesAdded.__sbOriginal || acts.messagesAdded;
      var patched = function (p) {
        var nav = window.reduxStore.getState().nav;
        var tab = nav && nav.selectedLocation && nav.selectedLocation.tab;
        if (tab && tab !== 'Chats' && p && p.conversationId && Array.isArray(p.messages)) {
          return window.reduxStore.dispatch({
            type: 'MESSAGES_ADDED',
            payload: {
              conversationId: p.conversationId,
              isActive: p.isActive,
              isJustSent: p.isJustSent,
              isNewMessage: p.isNewMessage,
              messages: p.messages,
            },
          });
        }
        return original.apply(this, arguments);
      };
      patched.__sbOriginal = original;
      acts.messagesAdded = patched;
    } catch (_) {}
  }
  patchMessagesAdded();

  window.__sb = {
    ping: function () {
      var s = window.reduxStore.getState();
      var me = null;
      try {
        var meConv = Object.values(s.conversations.conversationLookup).find(function (c) { return c.isMe; });
        me = meConv ? { id: meConv.id, title: safeTitle(meConv) } : null;
      } catch (_) {}
      // The six quick reactions Signal's own picker offers. It rides on the
      // account record, so it follows the user across devices -- worth reading
      // rather than hardcoding a row that disagrees with Signal's.
      var preferredReactions = [];
      try {
        var pref = (s.items || {}).preferredReactionEmoji;
        if (Array.isArray(pref)) preferredReactions = pref.filter(function (e) { return typeof e === 'string' && e; });
      } catch (_) {}
      return {
        ok: true,
        conversationCount: Object.keys(s.conversations.conversationLookup).length,
        me: me,
        preferredReactions: preferredReactions,
      };
    },

    listConversations: function (opts) {
      opts = opts || {};
      var s = window.reduxStore.getState();
      var lookup = s.conversations.conversationLookup;
      var out = [];
      for (var id in lookup) {
        var c = lookup[id];
        if (!c) continue;
        if (c.isArchived && !opts.includeArchived) continue;
        if (!c.activeAt && !c.isPinned) continue;
        out.push(formatConversation(c));
      }
      out.sort(function (a, b) {
        if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1;
        return (b.timestamp || 0) - (a.timestamp || 0);
      });
      return out;
    },

    // Who can be @mentioned in a conversation: the group's members minus the
    // user, as { aci, title }. A mention is addressed by ACI (see the sending
    // notes in docs/signal-internals.md); anything without one can't be
    // mentioned and is left out. Not a group -> [], since Signal only offers
    // mentions in groups.
    getMembers: function (id) {
      var cc = window.ConversationController;
      var conv = cc.get(id);
      if (!conv) return { error: 'conversation-not-found' };
      if (conv.get('type') !== 'group' || !conv.getMembers) return { members: [] };
      var meId = cc.getOurConversationId ? cc.getOurConversationId() : null;
      var members = [];
      var all = conv.getMembers() || [];
      for (var i = 0; i < all.length; i++) {
        var m = all[i];
        if (!m || m.id === meId) continue;
        var aci = m.getAci ? m.getAci() : null;
        var title = m.getTitle ? m.getTitle() : null;
        if (aci && title) members.push({ aci: aci, title: title });
      }
      members.sort(function (a, b) { return a.title.localeCompare(b.title); });
      return { members: members };
    },

    // Sends Signal is holding because a recipient's safety number changed.
    // Signal's job queue does not fail such a send: it parks it while
    // conversations.verificationDataByConversation has a PendingVerification
    // entry for the conversation (re-checking every 5 minutes), and its own
    // window raises the "safety number changed" dialog. Each entry lists the
    // serviceIds still to be approved, plus per story distribution list.
    pendingVerifications: function () {
      var cc = window.ConversationController;
      var data = window.reduxStore.getState().conversations.verificationDataByConversation || {};
      var out = [];
      for (var cid in data) {
        var d = data[cid];
        if (!d || d.type !== 'PendingVerification') continue;
        var ids = (d.serviceIdsNeedingVerification || []).slice();
        if (d.byDistributionId) {
          for (var dist in d.byDistributionId) {
            var sub = d.byDistributionId[dist];
            if (sub && sub.serviceIdsNeedingVerification) ids = ids.concat(sub.serviceIdsNeedingVerification);
          }
        }
        var seen = {};
        var contacts = [];
        for (var i = 0; i < ids.length; i++) {
          if (seen[ids[i]]) continue;
          seen[ids[i]] = true;
          var c = cc.get(ids[i]);
          contacts.push({ serviceId: ids[i], title: c && c.getTitle ? c.getTitle() : 'Unknown' });
        }
        var conv = cc.get(cid);
        out.push({ conversationId: cid, title: conv && conv.getTitle ? conv.getTitle() : 'Unknown', contacts: contacts });
      }
      return out;
    },

    // The two buttons of Signal's own safety-number dialog. Both act on EVERY
    // held conversation at once, exactly as that dialog does: "Send anyway"
    // approves each listed contact's new identity (verified ones drop back to
    // default) and releases the queue; cancel fails the held sends.
    confirmVerifications: async function () {
      var r = window.reduxActions.conversations.verifyConversationsStoppingSend();
      if (r && typeof r.then === 'function') await r;
      return { ok: true };
    },
    cancelVerifications: function () {
      window.reduxActions.conversations.cancelConversationVerification();
      return { ok: true };
    },

    getMessages: async function (id, opts) {
      opts = opts || {};
      var conv = window.ConversationController.get(id);
      if (!conv) return { error: 'conversation-not-found' };
      try {
        if (opts.older) {
          var st0 = window.reduxStore.getState().conversations.messagesByConversation[id];
          var oldestId = st0 && st0.messageIds && st0.messageIds.length ? st0.messageIds[0] : undefined;
          if (oldestId) await conv.loadOlderMessages(oldestId);
        } else {
          // loadNewestMessages() RESETS the loaded window to just the newest page,
          // which would discard any older messages the user expanded via "Load
          // older". This no-older path also serves the initial open (redux
          // empty -> loadNewestMessages). The background refresh (triggered by
          // the same redux change loadOlder causes, and by every new message)
          // hits this path, so calling
          // it unconditionally makes "Load older" appear broken: the older messages
          // flash in, then the next refresh collapses them away. Only (re)load when
          // the newest message isn't already in the window — once it is, redux
          // already tracks new arrivals and status changes, so we just read it.
          var st1 = window.reduxStore.getState().conversations.messagesByConversation[id];
          var ids1 = st1 && st1.messageIds ? st1.messageIds : null;
          var newestLoaded = !!(st1 && st1.metrics && st1.metrics.newest && ids1 && ids1.length &&
            st1.metrics.newest.id === ids1[ids1.length - 1]);
          if (!newestLoaded) await conv.loadNewestMessages(undefined, undefined);
        }
      } catch (e) {
        return { error: 'load-failed', detail: String(e) };
      }
      var s = window.reduxStore.getState();
      var mbc = s.conversations.messagesByConversation[id];
      var lookup = s.conversations.messagesLookup;
      var ids = (mbc && mbc.messageIds) || [];
      var messages = [];
      for (var i = 0; i < ids.length; i++) {
        var fm = formatMessage(lookup[ids[i]]);
        if (fm) messages.push(fm);
      }
      var convRedux = s.conversations.conversationLookup[id];
      var metrics = mbc && mbc.metrics ? mbc.metrics : null;
      return {
        conversation: convRedux ? formatConversation(convRedux)
          : { id: id, title: (conv.getTitle ? conv.getTitle() : 'Unknown'), type: conv.get('type') },
        messages: messages,
        oldestLoaded: ids.length ? ids[0] : null,
        hasOlder: metrics ? (metrics.oldest && ids.length && metrics.oldest.id !== ids[0]) : false,
      };
    },

    // Fetch decrypted attachment bytes for a loaded message, base64-encoded.
    // The message must already be in redux (it is whenever the UI shows it).
    // opts.thumbnail -> return the small poster image instead of the full media.
    getAttachment: async function (messageId, index, opts) {
      opts = opts || {};
      try {
        var lookup = window.reduxStore.getState().conversations.messagesLookup || {};
        var m = lookup[messageId];
        if (!m || !Array.isArray(m.attachments)) return { ok: false, error: 'message-not-loaded' };
        var a = m.attachments[index];
        if (!a) return { ok: false, error: 'attachment-not-found' };
        if (opts.thumbnail) {
          if (!a.thumbnail || !a.thumbnail.path) return { ok: false, error: 'no-thumbnail' };
          a = a.thumbnail;
        }
        return await fetchDecrypted(a);
      } catch (e) {
        return { ok: false, error: String(e) };
      }
    },

    // The hero image of a link preview. Same decrypt path as any attachment —
    // it *is* an ordinary v2 encrypted attachment, just hanging off
    // message.preview[index].image instead of message.attachments[index].
    getPreviewImage: async function (messageId, index) {
      try {
        var lookup = window.reduxStore.getState().conversations.messagesLookup || {};
        var m = lookup[messageId];
        if (!m || !Array.isArray(m.preview)) return { ok: false, error: 'message-not-loaded' };
        var p = m.preview[index];
        if (!p) return { ok: false, error: 'preview-not-found' };
        if (!p.image) return { ok: false, error: 'no-image' };
        return await fetchDecrypted(p.image);
      } catch (e) {
        return { ok: false, error: String(e) };
      }
    },

    // The little image beside a quoted reply: message.quote.attachments[0]
    // .thumbnail. A quote carries its own copy of it (Signal copies the whole
    // quoted message onto the reply), so this works even for a quote of a
    // message that is no longer loaded — or no longer exists.
    getQuoteThumbnail: async function (messageId) {
      try {
        var lookup = window.reduxStore.getState().conversations.messagesLookup || {};
        var m = lookup[messageId];
        if (!m || !m.quote) return { ok: false, error: 'message-not-loaded' };
        var a = (m.quote.attachments || [])[0];
        if (!a || !a.thumbnail) return { ok: false, error: 'no-thumbnail' };
        return await fetchDecrypted(a.thumbnail);
      } catch (e) {
        return { ok: false, error: String(e) };
      }
    },

    // Warm the link preview slot for text the user is still typing, so the
    // eventual send doesn't have to wait on a network fetch. No-op when the
    // user's setting is off. Fire-and-forget — the result lands in the global
    // slot that sendText reads.
    warmLinkPreview: function (text) {
      try {
        if (!bodyHasLink(text)) return { ok: true, grabbed: false };
        if (!linkPreviewsEnabled()) return { ok: true, grabbed: false, reason: 'disabled' };
        return { ok: true, grabbed: grabLinkPreview(text) };
      } catch (e) {
        return { ok: false, error: String(e) };
      }
    },

    // bodyRanges: optional [{ start, length, style }] — the formatting the
    // composer parsed out of its markdown-ish syntax. Signal's own composer
    // produces the identical shape from its toolbar. Sanitized server-side.
    //
    // opts.linkPreview asks for a link preview "postcard" to ride along. The
    // grab happens HERE rather than in the server, because the preview carries
    // its image as an in-memory Uint8Array — round-tripping those bytes out over
    // CDP and back in would serialize them as an integer-keyed object for no
    // reason. Resolving it in-page hands Signal the object it built, untouched.
    //
    // opts.quoteMessageId makes this a reply to that message (see buildQuote).
    // The id is resolved here for the same reason: the quote is built out of
    // redux, which only exists in this context.
    sendText: async function (id, body, bodyRanges, opts) {
      var conv = window.ConversationController.get(id);
      if (!conv) return { ok: false, error: 'conversation-not-found' };
      if (typeof body !== 'string' || !body.length) return { ok: false, error: 'empty-body' };
      opts = opts || {};
      try {
        var quote;
        if (opts.quoteMessageId) {
          // Unlike a link preview, a failed quote is NOT a nicety to swallow:
          // the user asked to reply to something specific, and a reply that
          // silently loses its quote reads as a non-sequitur in the chat.
          var q = await buildQuote(id, opts.quoteMessageId);
          if (q.error) return { ok: false, error: q.error };
          quote = q.quote;
        }
        var preview = [];
        if (opts.linkPreview) {
          // A preview is a nicety: a failure here must never cost the message.
          try {
            var p = await resolveLinkPreview(body, opts.timeoutMs);
            if (p && !p.image) p = await withFallbackImage(p, opts.fallbackImage);
            if (p) preview = [await withImageOnDisk(p)];
          } catch (_) {}
        }
        await conv.enqueueMessageForSend(
          {
            body: body,
            attachments: [],
            preview: preview,
            bodyRanges: Array.isArray(bodyRanges) ? bodyRanges : [],
            quote: quote,
          },
          { dontClearDraft: true },
        );
        return { ok: true, preview: preview.length > 0, quoted: !!quote };
      } catch (e) {
        return { ok: false, error: String(e) };
      }
    },

    // Send a message with one or more attachments (optionally with a text body).
    // files: [{ fileName, contentType, base64, width?, height? }].
    //
    // Each file is written to disk first (writeAttachmentToDisk: v2 encrypted,
    // per-file localKey — Signal 8.35+ refuses in-memory data), then the
    // on-disk attachment objects go to enqueueMessageForSend — the SAME
    // primitive sendText uses. Signal's own send path does the rest: thumbnail,
    // CDN upload, delivery. This deliberately avoids the
    // redux composer (processAttachments/sendMultiMediaMessage): that path is
    // coupled to the conversation being open/mounted in Signal's own window, so
    // driving it headlessly would be fragile and disruptive. (Confirmed by
    // probing the running app — the old window.Signal.Migrations API is gone.)
    sendMedia: async function (id, body, files, bodyRanges, opts) {
      var conv = window.ConversationController.get(id);
      if (!conv) return { ok: false, error: 'conversation-not-found' };
      if (!Array.isArray(files) || !files.length) return { ok: false, error: 'no-files' };
      opts = opts || {};
      try {
        var quote;
        if (opts.quoteMessageId) {
          var q = await buildQuote(id, opts.quoteMessageId);
          if (q.error) return { ok: false, error: q.error };
          quote = q.quote;
        }
        var attachments = [];
        for (var i = 0; i < files.length; i++) {
          var f = files[i] || {};
          if (typeof f.base64 !== 'string' || !f.base64) return { ok: false, error: 'empty-file' };
          var onDisk = await writeAttachmentToDisk(await base64ToBytes(f.base64));
          var att = {
            contentType: f.contentType || 'application/octet-stream',
            version: onDisk.version,
            path: onDisk.path,
            localKey: onDisk.localKey,
            plaintextHash: onDisk.plaintextHash,
            size: onDisk.size,
            fileName: f.fileName || 'attachment',
            clientUuid: crypto.randomUUID(),
            pending: false,
          };
          // Dimensions help images render at the right aspect ratio; optional.
          if (f.width) att.width = f.width;
          if (f.height) att.height = f.height;
          attachments.push(att);
        }
        await conv.enqueueMessageForSend(
          {
            body: typeof body === 'string' ? body : '',
            attachments: attachments,
            // No link preview on a message that carries media — Signal doesn't
            // put a card on one either; the attachment is the visual.
            preview: [],
            bodyRanges: Array.isArray(bodyRanges) ? bodyRanges : [],
            quote: quote,
          },
          { dontClearDraft: true },
        );
        return { ok: true };
      } catch (e) {
        return { ok: false, error: String(e) };
      }
    },

    markRead: async function (id) {
      var conv = window.ConversationController.get(id);
      if (!conv) return { ok: false, error: 'conversation-not-found' };
      try {
        // Signal's markRead takes the newest message as { received_at, sent_at }
        // (received_at drives which messages get marked read; sent_at is only
        // logged), NOT a bare timestamp. Passing Date.now() throws a SQL bind error
        // inside markConversationRead's getUnreadByConversationAndMarkRead, so the
        // read state silently never persisted -- the unread badge reappeared on
        // reload. lastMessageReceivedAt and timestamp on the conversation are
        // (observed to be) the newest message's received_at and sent_at, so we
        // needn't load any messages. (Signal's own redux markConversationRead action
        // is unusable here: it bails when the Signal window isn't the active window,
        // which it never is while we drive it headlessly.)
        var receivedAt = conv.get('lastMessageReceivedAt');
        if (receivedAt != null && conv.markRead) {
          await conv.markRead(
            { received_at: receivedAt, sent_at: conv.get('timestamp') },
            { sendReadReceipts: true }
          );
          // markRead recomputes unreadCount via a throttled async updater; flush it so
          // redux (and our SSE 'conversations' event) reflect the cleared count now
          // instead of up to a throttle window later.
          if (conv.throttledUpdateUnread && conv.throttledUpdateUnread.flush) {
            conv.throttledUpdateUnread.flush();
          }
        } else if (conv.get('unreadCount')) {
          // Unread messages exist but there's no received_at to mark from. Surface it
          // rather than reporting a false success -- a bare { ok: true } here would
          // re-create exactly the swallowed-failure that made the badge come back.
          return { ok: false, error: 'no-lastMessageReceivedAt' };
        }
        // A manual "mark as unread" flag isn't cleared by markRead -- clear it too, or
        // it (like the count) reappears on reload.
        if (conv.get('markedUnread') && conv.setMarkedUnread) {
          conv.setMarkedUnread(false);
        }
        return { ok: true };
      } catch (e) { return { ok: false, error: String(e) }; }
    },

    sendTyping: function (id, isTyping) {
      var conv = window.ConversationController.get(id);
      if (!conv || !conv.notifyTyping) return { ok: false };
      try { conv.notifyTyping({ isTyping: !!isTyping, fromMe: true }); return { ok: true }; }
      catch (e) { return { ok: false, error: String(e) }; }
    },

    // Edit the text of a message you already sent. Routes through Signal's own
    // composer action (the same one its UI fires) — it replaces the body, keeps
    // the message id, records an edit revision, and re-sends per Signal's edit
    // protocol so recipients see the update. Verified to work without the
    // conversation being open. There is NO conversation-model method for this in
    // current Signal (no enqueueEditMessageForSend); the composer thunk is the
    // path. Text-only: any attachments on the message are left untouched.
    editMessage: async function (conversationId, targetMessageId, body, bodyRanges) {
      var conv = window.ConversationController.get(conversationId);
      if (!conv) return { ok: false, error: 'conversation-not-found' };
      if (typeof body !== 'string' || !body.length) return { ok: false, error: 'empty-body' };
      try {
        var r = window.reduxActions.composer.sendEditedMessage(conversationId, {
          targetMessageId: targetMessageId,
          message: body,
          bodyRanges: Array.isArray(bodyRanges) ? bodyRanges : [],
        });
        if (r && typeof r.then === 'function') await r; // thunk returns a promise
        return { ok: true };
      } catch (e) {
        return { ok: false, error: String(e) };
      }
    },

    // Delete a message. forEveryone=false deletes it locally only (always works).
    // forEveryone=true is Signal's "unsend": it can fail (outside the time
    // window, send not delivered, or — like Note to Self — no other recipient to
    // retract from). The redux action does NOT throw on failure; instead, on
    // success the message's deletedForEveryone flag flips, and on failure Signal
    // raises a 'DeleteForEveryoneFailed' toast. So for the forEveryone path we
    // briefly watch both signals to return a real ok/fail to the caller (snapshot
    // the prior toast first so a stale one doesn't read as this call's failure).
    // Best-effort: toasts aren't keyed by message, so two unsends racing inside
    // the same window could cross signals, and a failure toast arriving after the
    // poll window reports as pending. The SSE refresh reconciles the true state.
    deleteMessage: async function (conversationId, messageId, forEveryone) {
      var conv = window.ConversationController.get(conversationId);
      if (!conv) return { ok: false, error: 'conversation-not-found' };
      try {
        if (!forEveryone) {
          var r = window.reduxActions.conversations.deleteMessages({
            conversationId: conversationId, messageIds: [messageId],
          });
          if (r && typeof r.then === 'function') await r;
          return { ok: true };
        }
        var prevToast = (window.reduxStore.getState().toast || {}).toast || null;
        var r2 = window.reduxActions.conversations.deleteMessagesForEveryone([messageId]);
        if (r2 && typeof r2.then === 'function') await r2;
        for (var i = 0; i < 30; i++) { // up to ~3s
          var st = window.reduxStore.getState();
          var m = st.conversations.messagesLookup[messageId];
          if (m && m.deletedForEveryone) return { ok: true };
          var t = (st.toast || {}).toast || null;
          if (t && t !== prevToast && t.toastType === 'DeleteForEveryoneFailed') {
            return { ok: false, error: 'delete-for-everyone-failed' };
          }
          await new Promise(function (res) { setTimeout(res, 100); });
        }
        return { ok: true, pending: true }; // SSE refresh reconciles the final state
      } catch (e) {
        return { ok: false, error: String(e) };
      }
    },

    // React to a message (remove=true retracts your own reaction). Signal allows
    // exactly ONE reaction per person per message, so sending a second emoji
    // replaces the first rather than adding to it -- there is no "change" call.
    //
    // Routes through the composer thunk, the same one Signal's own picker fires;
    // there is no reaction method on the conversation or message model. Like
    // deleteMessagesForEveryone it swallows its own failure and raises a toast
    // instead of throwing -- but unlike that one it awaits the send *inside* its
    // try, so by the time this await resolves the toast (if any) is already
    // dispatched. One check, no polling loop.
    sendReaction: async function (conversationId, messageId, emoji, remove) {
      var conv = window.ConversationController.get(conversationId);
      if (!conv) return { ok: false, error: 'conversation-not-found' };
      if (typeof emoji !== 'string' || !emoji) return { ok: false, error: 'invalid-emoji' };
      try {
        var prevToast = (window.reduxStore.getState().toast || {}).toast || null;
        var r = window.reduxActions.composer.reactToMessage(messageId, {
          emoji: emoji, remove: !!remove,
        });
        if (r && typeof r.then === 'function') await r;
        var t = (window.reduxStore.getState().toast || {}).toast || null;
        if (t && t !== prevToast && t.toastType === 'ReactionFailed') {
          return { ok: false, error: 'reaction-failed' };
        }
        return { ok: true };
      } catch (e) {
        return { ok: false, error: String(e) };
      }
    },
  };

  // Realtime: watch redux and queue coalesced change events for the server.
  // Installed exactly once, even across server restarts / re-injections.
  if (!window.__sbSubscribed) {
    window.__sbSubscribed = true;
    var prevLookup;
    var prevMBC;
    var prevML;
    window.reduxStore.subscribe(function () {
      try {
        var conv = window.reduxStore.getState().conversations;
        if (conv.conversationLookup !== prevLookup) {
          prevLookup = conv.conversationLookup;
          pushEvent({ type: 'conversations' });
        }
        var mbc = conv.messagesByConversation;
        if (mbc !== prevMBC) {
          if (prevMBC) {
            for (var cid in mbc) {
              if (mbc[cid] !== prevMBC[cid]) pushEvent({ type: 'messages', conversationId: cid });
            }
          }
          prevMBC = mbc;
        }
        // Reactions are the one message change that does NOT move
        // messagesByConversation: adding one replaces the entry in messagesLookup
        // and nothing else, so the loop above never sees it and a reaction from
        // anyone (including Signal Desktop itself) would never reach the browser.
        // Scanning the lookup is affordable because it only runs on the ticks
        // where the lookup was actually replaced, and compares references.
        var ml = conv.messagesLookup;
        if (ml !== prevML) {
          if (prevML) {
            var touched = null;
            for (var mid in ml) {
              var now = ml[mid], was = prevML[mid];
              if (!was || now === was || now.reactions === was.reactions) continue;
              var rcid = now.conversationId;
              if (!rcid) continue;
              // One event per conversation per tick: a batch of reactions
              // arriving together would otherwise queue a duplicate each.
              if (!touched) touched = {};
              if (touched[rcid]) continue;
              touched[rcid] = true;
              pushEvent({ type: 'messages', conversationId: rcid });
            }
          }
          prevML = ml;
        }
      } catch (_) {}
    });
  }

  // Its own once-per-renderer guard rather than a line in the subscriber above:
  // that one was installed by whichever server first reached this renderer, so
  // a check added to it only starts running when Signal reloads. A separate
  // flag lets this one arrive with a server restart.
  if (!window.__sbVerifySubscribed) {
    window.__sbVerifySubscribed = true;
    // Baseline taken now, so even the very next dispatch raising a hold is seen.
    var prevVerify = window.reduxStore.getState().conversations.verificationDataByConversation;
    window.reduxStore.subscribe(function () {
      try {
        var v = window.reduxStore.getState().conversations.verificationDataByConversation;
        if (v !== prevVerify) {
          prevVerify = v;
          pushEvent({ type: 'verification' });
        }
      } catch (_) {}
    });
  }

  window.__sbInstalled = true;
  return 'installed';
})()`;

// ---- Several servers on one Signal ----
//
// window.__sb is one global in one renderer, shared by every server bridged to
// this Signal (each worktree's `npm start`), and the last injector wins. So
// each server stamps the API it injects with its own identity (its "owner":
// { id, port, checkout, pid }), checks the stamp in the same evaluate as every
// call, and drains realtime events from a queue of its own. bridge.js acts on
// what these report.

// Drains run every 200ms while a server is up. One that has drained within
// PEER_LIVE_MS counts as a live peer, so a server that stopped stops being
// reported almost at once; its queue is kept for PEER_TTL_MS, so a server that
// stalls briefly loses no events, and dropped after that.
export const PEER_LIVE_MS = 1000;
export const PEER_TTL_MS = 5000;

// Returned instead of a call's result when window.__sb is not this server's.
export const FOREIGN_KEY = '__sbForeign';

/**
 * INSTALL_SCRIPT, stamped with the injecting server's identity. The stamp lives
 * on window.__sb itself, so any later install -- another server's, or an older
 * checkout's that knows nothing of stamps -- replaces it along with the API.
 */
export function installScriptFor(owner) {
  return `(function () {
  var r = ${INSTALL_SCRIPT};
  if (r === 'installed') window.__sb._owner = ${JSON.stringify(owner)};
  return r;
})()`;
}

/**
 * One RPC call, run only if window.__sb carries this server's stamp. Otherwise
 * it returns { [FOREIGN_KEY]: true, owner, present } (owner is the stamp found,
 * null when the API is missing or unstamped) and the bridge re-injects. The
 * check rides in the call's own evaluate, so it costs no extra round trip.
 * Meeting an unstamped API (an older checkout's) is noted in
 * window.__sbUnstampedAt, so every server's drain hears of it, not only the
 * one that met it and then replaced it.
 */
export function callScriptFor(ownerId, method, args) {
  const argList = args.map((a) => JSON.stringify(a === undefined ? null : a)).join(', ');
  return `(function () {
  var sb = window.__sb;
  var o = sb && sb._owner;
  if (!o || o.id !== ${JSON.stringify(ownerId)}) {
    if (sb && !o) window.__sbUnstampedAt = Date.now();
    return { ${FOREIGN_KEY}: true, owner: o || null, present: !!sb };
  }
  return sb.${method}(${argList});
})()`;
}

/**
 * Drains this server's own event queue. The redux subscriber pushes into the
 * one shared window.__sbQueue; each drain moves what has gathered there into
 * every live server's queue in window.__sbQueues, then takes only its own, so
 * no server steals another's events. Returns the other servers draining here
 * (peers), the stamp on window.__sb (apiOwner) and when any server last met an
 * unstamped one (unstampedAt), or installed: false if the API is not in this
 * context yet.
 */
export function drainScriptFor(owner) {
  return `(function () {
  if (!window.__sbInstalled || !Array.isArray(window.__sbQueue)) return { installed: false, events: [] };
  var me = ${JSON.stringify(owner)};
  var now = Date.now();
  var qs = window.__sbQueues || (window.__sbQueues = {});
  var mine = qs[me.id] || (qs[me.id] = { owner: me, events: [] });
  mine.seen = now;
  var fresh = window.__sbQueue;
  window.__sbQueue = [];
  var peers = [];
  for (var id in qs) {
    var q = qs[id];
    if (now - q.seen > ${PEER_TTL_MS}) { delete qs[id]; continue; }
    if (fresh.length) {
      q.events = q.events.concat(fresh);
      if (q.events.length > 2000) q.events.splice(0, q.events.length - 1000); // bound memory if a server stalls
    }
    if (id !== me.id && now - q.seen < ${PEER_LIVE_MS}) peers.push(q.owner);
  }
  var events = mine.events;
  mine.events = [];
  var sb = window.__sb;
  if (sb && !sb._owner) window.__sbUnstampedAt = now;
  return {
    installed: true, events: events, peers: peers,
    apiOwner: (sb && sb._owner) || null, apiPresent: !!sb, unstampedAt: window.__sbUnstampedAt || null,
  };
})()`;
}
