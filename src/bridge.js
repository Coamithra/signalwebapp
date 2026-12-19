// High-level Signal bridge. Wraps the CDP client + injected page API into a
// clean async interface, and emits realtime 'event' notifications drained from
// the in-page redux subscriber.

import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { CdpClient } from './cdp.js';
import { installScriptFor, callScriptFor, drainScriptFor, FOREIGN_KEY, PEER_TTL_MS } from './page-api.js';

// A server from a checkout older than the owner stamp drains the shared queue
// directly and registers no queue of its own, so the only sign of it is an
// unstamped window.__sb. It stays listed this long after any server last met
// one (the page keeps that time, window.__sbUnstampedAt, for all of them).
export const UNSTAMPED_TTL_MS = 60000;
// A repeat "page API replaced" log line per rival at most this often, so two
// servers taking turns on every call don't flood the console.
const TAKEOVER_LOG_EVERY_MS = 60000;

// Rival id for an unstamped window.__sb, which can't say whose it is.
export const UNSTAMPED = 'unstamped';

/** True for what a guarded call returns when window.__sb is not this server's. */
export function isForeign(result) {
  return !!(result && typeof result === 'object' && result[FOREIGN_KEY] === true);
}

/** One line naming a server, for logs. */
export function describeOwner(owner) {
  if (!owner || owner.id === UNSTAMPED) return 'a server from an older checkout (its page API carries no stamp)';
  return `${owner.checkout || 'unknown checkout'} on port ${owner.port ?? '?'} (pid ${owner.pid ?? '?'}, id ${owner.id})`;
}

/** Whose window.__sb this is when it isn't ours; null when it is ours or absent. */
export function foreignOwner(apiOwner, apiPresent, selfId) {
  if (apiOwner) return apiOwner.id === selfId ? null : apiOwner;
  return apiPresent ? { id: UNSTAMPED } : null;
}

/**
 * What one drain shows about other servers. A server with the stamp drains a
 * queue of its own for as long as it runs: it becomes a rival when it shows up
 * among the live peers and stays one until it has not been a peer for
 * PEER_TTL_MS, so one late drain doesn't make it flap. A peer on this server's
 * own port and checkout is this server's previous run (only one live process
 * can hold the port), not a rival. An unstamped window.__sb stands for an older
 * checkout's server, listed until UNSTAMPED_TTL_MS after any server last met
 * one (unstampedAt). `reinject` is true when window.__sb is someone else's and
 * its owner is not a rival (a stopped server's leftover, or an older checkout's
 * that never re-injects on a call): putting ours back then can't start two live
 * servers trading it every tick.
 * Pure: rivals is a new Map of id -> { owner, lastSeen, takeovers }.
 */
export function assessDrain(prev, { self, peers = [], apiOwner = null, apiPresent = false, unstampedAt = null }, now) {
  const rivals = new Map();
  const previousRun = (o) => o.port != null && o.port === self.port && o.checkout === self.checkout;
  for (const owner of peers) {
    if (!owner || owner.id === self.id || previousRun(owner)) continue;
    rivals.set(owner.id, { takeovers: 0, ...prev.get(owner.id), owner, lastSeen: now });
  }
  for (const [id, r] of prev) {
    if (id !== UNSTAMPED && !rivals.has(id) && now - r.lastSeen < PEER_TTL_MS) rivals.set(id, r);
  }
  const foreign = foreignOwner(apiOwner, apiPresent, self.id);
  const seenAt = foreign?.id === UNSTAMPED ? now : unstampedAt;
  if (seenAt != null && now - seenAt < UNSTAMPED_TTL_MS) {
    rivals.set(UNSTAMPED, { takeovers: 0, ...prev.get(UNSTAMPED), owner: { id: UNSTAMPED }, lastSeen: seenAt });
  }
  const reinject = !!foreign && (foreign.id === UNSTAMPED || !rivals.has(foreign.id));
  return { rivals, reinject };
}

/** A fresh identity for this server: an id plus what a human needs to find it. */
export function makeOwner({ port, checkout } = {}) {
  return { id: randomUUID().slice(0, 8), port: port ?? null, checkout: checkout ?? null, pid: process.pid };
}

export class SignalBridge extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.cdp = new CdpClient(opts);
    // Who this server is, stamped on the page API it injects (see page-api.js).
    this.owner = opts.owner || makeOwner();
    // Other servers bridged to the same Signal: id -> { owner, lastSeen, takeovers }.
    this.rivals = new Map();
    this._takeoverLoggedAt = new Map(); // rival id -> ms of its last takeover log line
    this._injected = false;
    this._drainTimer = null;
    this._drainMs = opts.drainMs || 200;
    this.status = 'connecting'; // connecting | ready | disconnected

    this.cdp.on('connected', () => {
      this._injected = false;
    });
    this.cdp.on('context-changed', () => {
      this._injected = false; // fresh isolated context -> must re-inject
    });
    this.cdp.on('disconnected', () => {
      this._injected = false;
      this._setStatus('disconnected');
    });
    this.cdp.on('reconnecting', () => {
      this._setStatus('connecting');
    });
  }

  // Emits only on transition, so SSE never carries a status that didn't move.
  _setStatus(status) {
    if (this.status === status) return;
    this.status = status;
    this.emit('status', status);
  }

  async start() {
    this.cdp.start();
    // The drain loop starts first and unconditionally: it injects whenever the
    // API is missing, so it is also the retry for a Signal that is not ready
    // yet. Started only after a successful first injection, a server launched
    // at login alongside a still-loading Signal never had one: every RPC call
    // injects on demand, so /api/status said 'ready', while no realtime event
    // ever reached the server (no live messages, no auto-TLDR) until restart.
    this._startDrainLoop();
    await this.cdp.whenReady();
    await this._ensureInjected(); // raises status to 'ready'
  }

  stop() {
    if (this._drainTimer) clearInterval(this._drainTimer);
    this.cdp.close();
  }

  async _ensureInjected() {
    if (this._injected && this.cdp.isConnected) return;
    const result = await this.cdp.evaluate(installScriptFor(this.owner));
    if (result === 'not-ready') {
      throw new Error('Signal app not fully loaded yet');
    }
    this._injected = true;
    // The way back up: the event handlers above only ever lower the status, so
    // a successful injection is what declares the bridge working — HERE, not in
    // the drain loop, because an RPC call racing the next drain tick injects
    // first and the tick would then skip its raise, leaving /api/status on
    // 'connecting' forever (with every call succeeding) after a reconnect.
    this._setStatus('ready');
  }

  _startDrainLoop() {
    if (this._drainTimer) clearInterval(this._drainTimer);
    this._drainTimer = setInterval(() => {
      this._drain().catch(() => {
        /* transient during reloads; next tick recovers */
      });
    }, this._drainMs);
  }

  async _drain() {
    if (!this.cdp.isConnected) return;
    if (!this._injected) {
      await this._ensureInjected(); // raises status back to 'ready'
      return;
    }
    const res = await this.cdp.evaluate(drainScriptFor(this.owner));
    if (!res || res.installed === false) {
      this._injected = false;
      return;
    }
    const { rivals, reinject } = assessDrain(this.rivals, {
      self: this.owner, peers: res.peers, apiOwner: res.apiOwner, apiPresent: res.apiPresent,
      unstampedAt: res.unstampedAt,
    }, Date.now());
    this._setRivals(rivals);
    this._emitEvents(res.events || []);
    // A live rival's API is left alone here (the next call puts ours back);
    // replacing it from the drain loop would have two servers trading it every tick.
    if (reinject) {
      this._injected = false;
      await this._ensureInjected();
    }
  }

  _emitEvents(events) {
    if (!events.length) return;

    // Coalesce: at most one 'conversations' event + one per changed conversation.
    let conversationsDirty = false;
    let verificationDirty = false;
    const dirtyMessageConvos = new Set();
    for (const e of events) {
      if (e.type === 'conversations') conversationsDirty = true;
      else if (e.type === 'verification') verificationDirty = true;
      else if (e.type === 'messages' && e.conversationId) dirtyMessageConvos.add(e.conversationId);
    }
    if (conversationsDirty) this.emit('event', { type: 'conversations' });
    if (verificationDirty) this.emit('event', { type: 'verification' });
    for (const cid of dirtyMessageConvos) {
      this.emit('event', { type: 'messages', conversationId: cid });
    }
  }

  // ---- RPC surface ----

  // Every call checks, in its own evaluate, that window.__sb is still this
  // server's. If another server replaced it, record that, put ours back and run
  // the call again; two attempts more cover a rival re-injecting in between.
  async _call(method, ...args) {
    const script = callScriptFor(this.owner.id, method, args);
    for (let attempt = 0; ; attempt++) {
      await this._ensureInjected();
      const result = await this.cdp.evaluate(script);
      if (!isForeign(result)) return result;
      this._injected = false;
      this._noteTakeover(result);
      if (attempt === 2) throw new Error(`Signal page API keeps being replaced by another server: ${describeOwner(foreignOwner(result.owner, result.present, this.owner.id))}`);
    }
  }

  /** Other servers bridged to this Signal, for /api/status and the UI. */
  rivalList() {
    return [...this.rivals.values()].map((r) => ({
      ...r.owner,
      lastSeen: r.lastSeen,
      takeovers: r.takeovers,
      // An older checkout drains the shared queue itself, so the events it
      // takes never reach this server.
      takesEvents: r.owner.id === UNSTAMPED,
    }));
  }

  _noteTakeover({ owner, present }) {
    const foreign = foreignOwner(owner, present, this.owner.id);
    if (!foreign) return; // API simply gone (Signal reloaded): a plain re-inject
    const now = Date.now();
    const next = new Map(this.rivals);
    const was = next.get(foreign.id);
    // A stamped server becomes a rival through the drain, once it is seen
    // draining; an unstamped one has no other way in.
    if (was || foreign.id === UNSTAMPED) {
      next.set(foreign.id, { takeovers: 0, ...was, owner: foreign, lastSeen: now });
      next.get(foreign.id).takeovers++;
    }
    this._setRivals(next);
    const loggedAt = this._takeoverLoggedAt.get(foreign.id);
    if (loggedAt == null || now - loggedAt >= TAKEOVER_LOG_EVERY_MS) {
      this._takeoverLoggedAt.set(foreign.id, now);
      this.emit('warning', `page API had been replaced by ${describeOwner(foreign)}; re-injected this server's`);
    }
  }

  _setRivals(next) {
    const prev = this.rivals;
    this.rivals = next;
    let changed = false;
    for (const [id, r] of next) {
      if (prev.has(id)) continue;
      changed = true;
      this.emit('warning',
        `another server is bridged to this Signal: ${describeOwner(r.owner)}. ` +
        'Whichever calls Signal puts its own window.__sb back, so both keep working' +
        (id === UNSTAMPED
          ? ', but it drains the shared event queue itself: realtime events are split between the two.'
          : '; each gets every realtime event.'));
    }
    for (const [id, r] of prev) {
      if (next.has(id)) continue;
      changed = true;
      this._takeoverLoggedAt.delete(id);
      // An older checkout's server leaves no trace once its API is replaced,
      // so its warning lapsing says nothing about whether it still runs.
      this.emit('warning', id === UNSTAMPED
        ? `no unstamped page API met for ${UNSTAMPED_TTL_MS / 1000}s; an older checkout's server may still be running and taking realtime events`
        : `rival server gone: ${describeOwner(r.owner)}`);
    }
    if (changed) this.emit('rivals', this.rivalList());
  }

  ping() {
    return this._call('ping');
  }

  listConversations(opts = {}) {
    return this._call('listConversations', opts);
  }

  getMessages(id, opts = {}) {
    return this._call('getMessages', id, opts);
  }

  // A group's members as [{ aci, title }] (minus the user), for @mentions.
  getMembers(id) {
    return this._call('getMembers', id);
  }

  // Sends Signal is holding until the user accepts a changed safety number.
  pendingVerifications() {
    return this._call('pendingVerifications');
  }

  // "Send anyway" / cancel for every held conversation, like Signal's dialog.
  confirmVerifications() {
    return this._call('confirmVerifications');
  }

  cancelVerifications() {
    return this._call('cancelVerifications');
  }

  getAttachment(messageId, index, opts = {}) {
    return this._call('getAttachment', messageId, index, opts);
  }

  // Hero image of a link preview: message.preview[index].image.
  getPreviewImage(messageId, index) {
    return this._call('getPreviewImage', messageId, index);
  }

  // Thumbnail beside a quoted reply: message.quote.attachments[0].thumbnail.
  getQuoteThumbnail(messageId) {
    return this._call('getQuoteThumbnail', messageId);
  }

  // Ask Signal to start fetching a link preview for text still being typed, so
  // sendText finds one waiting instead of blocking on the network.
  warmLinkPreview(text) {
    return this._call('warmLinkPreview', text);
  }

  // bodyRanges: optional [{ start, length, style }] formatting (see page-api.js).
  // opts.linkPreview attaches a link preview card (resolved in-page; see
  // page-api.js for why the grab can't happen out here). opts.quoteMessageId
  // makes the message a reply to that message (the quote is built in-page too,
  // out of redux).
  sendText(id, body, bodyRanges, opts = {}) {
    return this._call('sendText', id, body, bodyRanges || [], opts);
  }

  // files: [{ fileName, contentType, base64, width?, height? }]. The base64
  // rides inside the evaluate expression (_call JSON-stringifies args), so the
  // server caps total payload size before calling this. opts as sendText's,
  // minus linkPreview (Signal doesn't card a message carrying media).
  sendMedia(id, body, files, bodyRanges, opts = {}) {
    return this._call('sendMedia', id, body, files, bodyRanges || [], opts);
  }

  markRead(id) {
    return this._call('markRead', id);
  }

  sendTyping(id, isTyping) {
    return this._call('sendTyping', id, isTyping);
  }

  editMessage(conversationId, targetMessageId, body, bodyRanges) {
    return this._call('editMessage', conversationId, targetMessageId, body, bodyRanges || []);
  }

  // forEveryone=true is Signal's "unsend" (can fail); false deletes locally only.
  deleteMessage(conversationId, messageId, forEveryone) {
    return this._call('deleteMessage', conversationId, messageId, !!forEveryone);
  }

  // One reaction per person per message: sending a second emoji replaces the
  // first, and remove=true retracts it.
  sendReaction(conversationId, messageId, emoji, remove) {
    return this._call('sendReaction', conversationId, messageId, emoji, !!remove);
  }
}
