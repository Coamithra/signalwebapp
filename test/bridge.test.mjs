// Tests for several servers sharing one Signal: the owner stamp, the guarded
// call and the per-server drain queues (src/page-api.js), and the bridge's
// rival bookkeeping (src/bridge.js). Also the wrapper INSTALL_SCRIPT puts
// around Signal's messagesAdded action, and a bridge started before Signal is
// ready.
//
// The injected scripts run for real against a fake `window`, and the bridges
// talk to it through a fake CDP client that evaluates each expression there,
// so nothing touches Signal. What a real renderer adds (isolated contexts,
// reloads, CDP failures) is still checked by hand only.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  INSTALL_SCRIPT, installScriptFor, callScriptFor, drainScriptFor, FOREIGN_KEY, PEER_TTL_MS, PEER_LIVE_MS,
} from '../src/page-api.js';
import {
  SignalBridge, assessDrain, foreignOwner, describeOwner, isForeign, makeOwner,
  UNSTAMPED, UNSTAMPED_TTL_MS,
} from '../src/bridge.js';

// Just enough of Signal's renderer for INSTALL_SCRIPT and __sb.ping.
function fakeWindow() {
  const win = {
    reduxStore: {
      getState: () => ({ conversations: { conversationLookup: {} }, items: {} }),
      subscribe(fn) { win.notify = fn; },
    },
    ConversationController: { getOurConversation: () => null, getAll: () => [] },
  };
  return win;
}

const run = (win, expr) => new Function('window', `return ${expr}`)(win);

// A bridge whose CDP client evaluates against `win`, with its warnings and
// rival-list emissions collected.
function bridgeOn(win, owner) {
  const b = new SignalBridge({ owner });
  b.cdp = { isConnected: true, evaluate: async (expr) => run(win, expr) };
  b.warnings = [];
  b.rivalEmits = [];
  b.on('warning', (m) => b.warnings.push(m));
  b.on('rivals', (r) => b.rivalEmits.push(r));
  return b;
}

const A = { id: 'aaaa1111', port: 7700, checkout: 'C:\\repo', pid: 1 };
const B = { id: 'bbbb2222', port: 7701, checkout: 'C:\\repo\\.trees\\it\'s "new"', pid: 2 };

// ---------- page-api.js ----------

test('installScriptFor stamps the API it installs, and the stamp survives quotes and backslashes', () => {
  const win = fakeWindow();
  assert.equal(run(win, installScriptFor(B)), 'installed');
  assert.deepEqual(win.__sb._owner, B);
});

test('installScriptFor leaves no stamp when Signal is not ready', () => {
  const win = {};
  assert.equal(run(win, installScriptFor(A)), 'not-ready');
  assert.equal(win.__sb, undefined);
});

test('a plain INSTALL_SCRIPT (an older checkout) replaces the stamp along with the API', () => {
  const win = fakeWindow();
  run(win, installScriptFor(A));
  run(win, INSTALL_SCRIPT);
  assert.equal(win.__sb._owner, undefined);
});

// A fake window whose Signal is on `tab`, recording what reaches Signal's own
// messagesAdded and what is dispatched to the store directly.
function windowOnTab(tab) {
  const win = fakeWindow();
  win.calls = [];
  win.dispatched = [];
  const state = win.reduxStore.getState();
  win.reduxStore.getState = () => ({ ...state, nav: tab ? { selectedLocation: { tab } } : undefined });
  win.reduxStore.dispatch = (action) => { win.dispatched.push(action); };
  win.signalMessagesAdded = (p) => { win.calls.push(p); return 'signal'; };
  win.reduxActions = { conversations: { messagesAdded: win.signalMessagesAdded } };
  return win;
}

const ADDED = { conversationId: 'c1', isActive: false, isJustSent: false, isNewMessage: false, messages: [{ id: 'm1' }] };

test('messagesAdded reaches the reducer while Signal is on another tab than Chats', () => {
  const win = windowOnTab('Settings');
  run(win, INSTALL_SCRIPT);
  win.reduxActions.conversations.messagesAdded({ ...ADDED, extra: 'dropped' });
  assert.deepEqual(win.calls, []);
  assert.deepEqual(win.dispatched, [{ type: 'MESSAGES_ADDED', payload: ADDED }]);
});

test('messagesAdded is Signal\'s own on the Chats tab, and where there is no nav state', () => {
  for (const tab of ['Chats', null]) {
    const win = windowOnTab(tab);
    run(win, INSTALL_SCRIPT);
    assert.equal(win.reduxActions.conversations.messagesAdded(ADDED), 'signal');
    assert.deepEqual(win.calls, [ADDED]);
    assert.deepEqual(win.dispatched, []);
  }
});

test('re-installing wraps Signal\'s messagesAdded once, not the previous wrapper', () => {
  const win = windowOnTab('Chats');
  run(win, installScriptFor(A));
  run(win, installScriptFor(B));
  assert.equal(win.reduxActions.conversations.messagesAdded.__sbOriginal, win.signalMessagesAdded);
  win.reduxActions.conversations.messagesAdded(ADDED);
  assert.equal(win.calls.length, 1);
});

test('callScriptFor runs the method only while the API carries the caller\'s stamp', async () => {
  const win = fakeWindow();
  run(win, installScriptFor(A));
  const ok = await run(win, callScriptFor(A.id, 'ping', []));
  assert.equal(ok.ok, true);

  run(win, installScriptFor(B));
  assert.deepEqual(await run(win, callScriptFor(A.id, 'ping', [])), { [FOREIGN_KEY]: true, owner: B, present: true });

  run(win, INSTALL_SCRIPT);
  assert.deepEqual(await run(win, callScriptFor(A.id, 'ping', [])), { [FOREIGN_KEY]: true, owner: null, present: true });

  delete win.__sb;
  assert.deepEqual(await run(win, callScriptFor(A.id, 'ping', [])), { [FOREIGN_KEY]: true, owner: null, present: false });
});

test('callScriptFor passes undefined arguments as null', () => {
  assert.match(callScriptFor('x', 'getMessages', ['c1', undefined]), /sb\.getMessages\("c1", null\)/);
});

test('drainScriptFor reports not installed before the API is', () => {
  assert.deepEqual(run({}, drainScriptFor(A)), { installed: false, events: [] });
});

test('every draining server gets every event, and sees the others as peers', () => {
  const win = fakeWindow();
  run(win, installScriptFor(A));
  run(win, drainScriptFor(A));
  run(win, drainScriptFor(B));
  win.__sbQueue.push({ type: 'conversations' });

  const a = run(win, drainScriptFor(A));
  assert.deepEqual(a.events, [{ type: 'conversations' }]);
  assert.deepEqual(a.peers, [B]);
  assert.deepEqual(a.apiOwner, A);
  assert.equal(a.apiPresent, true);

  win.__sbQueue.push({ type: 'messages', conversationId: 'c1' });
  const b = run(win, drainScriptFor(B));
  assert.deepEqual(b.events, [{ type: 'conversations' }, { type: 'messages', conversationId: 'c1' }]);
  assert.deepEqual(b.peers, [A]);
  assert.deepEqual(run(win, drainScriptFor(A)).events, [{ type: 'messages', conversationId: 'c1' }]);
});

test('a server that has not drained for PEER_LIVE_MS is no peer, but its queue still fills', () => {
  const win = fakeWindow();
  run(win, installScriptFor(A));
  run(win, drainScriptFor(B));
  win.__sbQueues[B.id].seen = Date.now() - PEER_LIVE_MS - 1;
  win.__sbQueue.push({ type: 'conversations' });
  assert.deepEqual(run(win, drainScriptFor(A)).peers, []);
  assert.deepEqual(run(win, drainScriptFor(B)).events, [{ type: 'conversations' }]);
});

test('a server that stops draining is dropped after PEER_TTL_MS', () => {
  const win = fakeWindow();
  run(win, installScriptFor(A));
  run(win, drainScriptFor(B));
  win.__sbQueues[B.id].seen = Date.now() - PEER_TTL_MS - 1;
  assert.deepEqual(run(win, drainScriptFor(A)).peers, []);
  assert.equal(win.__sbQueues[B.id], undefined);
});

test('a stalled server\'s queue stays bounded', () => {
  const win = fakeWindow();
  run(win, installScriptFor(A));
  run(win, drainScriptFor(B));
  for (let i = 0; i < 2500; i++) win.__sbQueue.push({ type: 'conversations' });
  run(win, drainScriptFor(A));
  assert.ok(win.__sbQueues[B.id].events.length <= 2000);
});

// ---------- bridge.js helpers ----------

test('isForeign recognises only the guarded call\'s sentinel', () => {
  assert.equal(isForeign({ [FOREIGN_KEY]: true, owner: null }), true);
  for (const v of [null, undefined, 0, 'x', [], { ok: true }, { [FOREIGN_KEY]: 'yes' }]) assert.equal(isForeign(v), false);
});

test('foreignOwner tells ours, someone else\'s, unstamped and absent apart', () => {
  assert.equal(foreignOwner(A, true, A.id), null);
  assert.equal(foreignOwner(B, true, A.id), B);
  assert.deepEqual(foreignOwner(null, true, A.id), { id: UNSTAMPED });
  assert.equal(foreignOwner(null, false, A.id), null);
});

test('describeOwner names the checkout and port, or says the API is unstamped', () => {
  assert.equal(describeOwner(B), `${B.checkout} on port 7701 (pid 2, id bbbb2222)`);
  assert.match(describeOwner({ id: UNSTAMPED }), /older checkout/);
});

test('makeOwner gives each server its own id', () => {
  const a = makeOwner({ port: 1, checkout: 'x' });
  assert.equal(a.port, 1);
  assert.equal(a.checkout, 'x');
  assert.equal(a.pid, process.pid);
  assert.notEqual(a.id, makeOwner().id);
});

test('assessDrain: a live peer becomes a rival, keeping its takeover count', () => {
  const prev = new Map([[B.id, { owner: B, lastSeen: 0, takeovers: 3 }]]);
  const { rivals, reinject } = assessDrain(prev, { self: A, peers: [B, A], apiOwner: B, apiPresent: true }, 1000);
  assert.deepEqual([...rivals.keys()], [B.id]);
  assert.deepEqual(rivals.get(B.id), { owner: B, lastSeen: 1000, takeovers: 3 });
  assert.equal(reinject, false, 'a live rival holding the API is left to the next call');
});

test('assessDrain keeps a rival through late drains until PEER_TTL_MS, then drops it', () => {
  const prev = new Map([[B.id, { owner: B, lastSeen: 1000, takeovers: 0 }]]);
  const ours = { self: A, peers: [], apiOwner: A, apiPresent: true };
  assert.equal(assessDrain(prev, ours, 1000 + PEER_TTL_MS - 1).rivals.has(B.id), true);
  assert.equal(assessDrain(prev, ours, 1000 + PEER_TTL_MS).rivals.has(B.id), false);
});

test("assessDrain does not count this server's own previous run as a rival", () => {
  const previousRun = { ...A, id: 'old00000', pid: 99 };
  assert.equal(assessDrain(new Map(), { self: A, peers: [previousRun] }, 0).rivals.size, 0);
  const elsewhere = { ...A, id: 'other000', checkout: 'C:\\other' };
  assert.equal(assessDrain(new Map(), { self: A, peers: [elsewhere] }, 0).rivals.size, 1);
});

test('assessDrain re-injects over a stopped server\'s leftover API without listing it', () => {
  const { rivals, reinject } = assessDrain(new Map(), { self: A, peers: [], apiOwner: B, apiPresent: true }, 0);
  assert.equal(rivals.size, 0);
  assert.equal(reinject, true);
});

test('assessDrain lists an unstamped API, re-injects over it, and forgets it UNSTAMPED_TTL_MS after the page last met one', () => {
  const first = assessDrain(new Map(), { self: A, apiOwner: null, apiPresent: true }, 0);
  assert.equal(first.reinject, true);
  assert.deepEqual(first.rivals.get(UNSTAMPED), { owner: { id: UNSTAMPED }, lastSeen: 0, takeovers: 0 });

  // Another server met it and put its own API back: this one hears of it from the page.
  const later = { self: A, peers: [B], apiOwner: B, apiPresent: true, unstampedAt: 0 };
  assert.equal(assessDrain(new Map(), later, UNSTAMPED_TTL_MS - 1).rivals.has(UNSTAMPED), true);
  assert.equal(assessDrain(new Map(), later, UNSTAMPED_TTL_MS).rivals.has(UNSTAMPED), false);
  assert.equal(assessDrain(first.rivals, later, 1).reinject, false);
  assert.equal(assessDrain(first.rivals, later, 1).rivals.get(UNSTAMPED).takeovers, 0);
});

// ---------- two bridges on one Signal ----------

test('a bridge started before Signal is ready still drains events once Signal is', async () => {
  // Signal relaunched at login is still loading when the server starts: the
  // first injection says 'not-ready' and start() rejects. The drain loop must
  // already be running, or no realtime event ever arrives (and auto-TLDR,
  // which only hears events, never fires) although every RPC call works.
  const win = { reduxStore: null, ConversationController: null };
  const b = new SignalBridge({ owner: A, drainMs: 5 });
  b.cdp = { isConnected: true, start() {}, close() {}, whenReady: async () => {}, evaluate: async (expr) => run(win, expr) };
  const events = [];
  b.on('event', (e) => events.push(e));
  try {
    await assert.rejects(b.start(), /not fully loaded/);
    Object.assign(win, fakeWindow()); // Signal finishes loading
    const deadline = Date.now() + 2000;
    while (!win.__sbQueues && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
    win.__sbQueue.push({ type: 'messages', conversationId: 'c1' });
    while (!events.length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(events, [{ type: 'messages', conversationId: 'c1' }]);
    assert.equal(b.status, 'ready');
  } finally {
    b.stop();
  }
});

test('two bridges on one Signal both keep working, see each other, and both get every event', async () => {
  const win = fakeWindow();
  const a = bridgeOn(win, A);
  const b = bridgeOn(win, B);

  assert.equal((await a.ping()).ok, true);
  assert.equal((await b.ping()).ok, true); // b's install replaced a's API
  assert.equal(win.__sb._owner.id, B.id);
  assert.equal((await a.ping()).ok, true, 'a puts its own API back and the call goes through');
  assert.equal(win.__sb._owner.id, A.id);
  assert.match(a.warnings.join('\n'), /replaced by C:\\repo\\\.trees.* on port 7701/);

  const events = { a: [], b: [] };
  a.on('event', (e) => events.a.push(e));
  b.on('event', (e) => events.b.push(e));
  await a._drain();
  await b._drain();
  win.__sbQueue.push({ type: 'messages', conversationId: 'c1' });
  await a._drain();
  await b._drain();
  assert.deepEqual(events.a, [{ type: 'messages', conversationId: 'c1' }]);
  assert.deepEqual(events.b, [{ type: 'messages', conversationId: 'c1' }]);

  assert.deepEqual(b.rivalList().map((r) => [r.id, r.port, r.takesEvents]), [[A.id, 7700, false]]);
  assert.deepEqual(a.rivalList().map((r) => r.id), [B.id]);
  assert.equal(a.rivalEmits.length, 1);
  assert.match(a.warnings.join('\n'), /another server is bridged to this Signal: C:\\repo\\\.trees/);

  assert.equal(win.__sb._owner.id, A.id, 'neither drain took the API from a live peer');
  await b.ping();
  assert.equal(b.rivalList()[0].takeovers, 1);
});

test('a bridge reports and recovers from an older checkout\'s unstamped API', async () => {
  const win = fakeWindow();
  const a = bridgeOn(win, A);
  await a.ping();
  run(win, INSTALL_SCRIPT); // an older checkout's server re-injects
  await a._drain();
  assert.equal(win.__sb._owner.id, A.id, 'the drain re-injected');
  const [rival] = a.rivalList();
  assert.equal(rival.id, UNSTAMPED);
  assert.equal(rival.takesEvents, true);
  assert.match(a.warnings.join('\n'), /older checkout.*split/s);

  run(win, INSTALL_SCRIPT);
  assert.equal((await a.ping()).ok, true);
  assert.equal(a.rivalList()[0].takeovers, 1);
});

test('every bridge hears of an unstamped API, not only the one that replaced it', async () => {
  const win = fakeWindow();
  const a = bridgeOn(win, A);
  const b = bridgeOn(win, B);
  await a.ping();
  await a._drain();
  await b._drain();
  run(win, INSTALL_SCRIPT);
  await a._drain(); // meets it and re-injects
  await b._drain(); // sees only a's stamp now
  assert.deepEqual(b.rivalList().map((r) => r.id).sort(), [A.id, UNSTAMPED].sort());
});

test('a call gives up, naming the rival, when its API is replaced on every attempt', async () => {
  const win = fakeWindow();
  const a = bridgeOn(win, A);
  const evaluate = a.cdp.evaluate;
  a.cdp.evaluate = async (expr) => {
    if (expr.includes('sb.ping(')) run(win, installScriptFor(B));
    return evaluate(expr);
  };
  await assert.rejects(a.ping(), /keeps being replaced by another server: C:\\repo\\\.trees/);
});
