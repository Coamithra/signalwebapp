// The Signal-side half of @mentions and held sends, driven through the real
// INSTALL_SCRIPT against a fake window: how page-api.js inlines mentions into
// a message (and reports where they landed), lists a group's members, and
// reports sends held behind a changed safety number.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { INSTALL_SCRIPT } from '../src/page-api.js';

const P = '\uFFFC';
const ANN = '15add3ef-e4bf-4ea1-8a03-6883f2e856f2';
const ME = 'edc28fb8-ae1d-4175-ba29-775e694f4f9a';
const BO = '941e8655-10a8-4dde-962d-25add5a0a62c';

function model(id, attrs, extra = {}) {
  return { id, attributes: attrs, get: (k) => attrs[k], getTitle: () => attrs.title, ...extra };
}

function fakeWindow({ messages = [], verification = {} } = {}) {
  const people = {
    [ANN]: model('c-ann', { title: 'Ann Lee', type: 'private' }, { getAci: () => ANN }),
    [ME]: model('c-me', { title: 'Me', type: 'private' }, { getAci: () => ME }),
    [BO]: model('c-bo', { title: 'Bo', type: 'private' }, { getAci: () => BO }),
  };
  const group = model('g1', { title: 'Team', type: 'group' }, {
    getMembers: () => [people[BO], people[ME], people[ANN]],
  });
  const byId = { g1: group, 'c-ann': people[ANN], 'c-me': people[ME], 'c-bo': people[BO], ...people };
  const state = {
    conversations: {
      conversationLookup: { 'c-me': { id: 'c-me', isMe: true }, 'c-ann': { id: 'c-ann' } },
      messagesByConversation: {
        g1: { messageIds: messages.map((m) => m.id), metrics: { newest: { id: messages.at(-1)?.id } } },
      },
      messagesLookup: Object.fromEntries(messages.map((m) => [m.id, m])),
      verificationDataByConversation: verification,
    },
    items: {},
  };
  const win = {
    subscribers: [],
    state,
    reduxStore: { getState: () => win.state, subscribe(fn) { win.subscribers.push(fn); } },
    reduxActions: { conversations: {} },
    ConversationController: {
      get: (id) => byId[id],
      getAll: () => Object.values(byId),
      getOurConversation: () => people[ME],
      getOurConversationId: () => 'c-me',
    },
  };
  new Function('window', `return ${INSTALL_SCRIPT}`)(win);
  return win;
}

test('mentions are inlined as @Name and reported where they landed', async () => {
  const body = `hi ${P}, ${P}!`;
  const win = fakeWindow({ messages: [{
    id: 'm1', type: 'incoming', body,
    bodyRanges: [
      { start: 3, length: 1, mentionAci: ANN },
      { start: 6, length: 1, mentionAci: ME },
      { start: 0, length: 9, style: 1 }, // bold over everything
    ],
  }] });
  const { messages } = await win.__sb.getMessages('g1', {});
  const m = messages[0];
  assert.equal(m.text, 'hi @Ann Lee, @Me!');
  assert.deepEqual(m.mentions, [
    { start: 3, length: 8, isMe: false },
    { start: 13, length: 3, isMe: true },
  ]);
  assert.deepEqual(m.bodyRanges, [{ start: 0, length: 17, style: 1 }]);
});

test('an unknown mention falls back on replacementText; a malformed one is skipped', async () => {
  const win = fakeWindow({ messages: [{
    id: 'm1', type: 'incoming', body: `${P} x`,
    bodyRanges: [
      { start: 0, length: 1, mentionAci: '00000000-0000-0000-0000-000000000000', replacementText: 'Stranger' },
      { start: 40, length: 1, mentionAci: ANN },
    ],
  }] });
  const m = (await win.__sb.getMessages('g1', {})).messages[0];
  assert.equal(m.text, '@Stranger x');
  assert.deepEqual(m.mentions, [{ start: 0, length: 9, isMe: false }]);
});

test('getMembers lists the group minus the user, by name; not a group -> none', () => {
  const win = fakeWindow();
  assert.deepEqual(win.__sb.getMembers('g1'), { members: [{ aci: ANN, title: 'Ann Lee' }, { aci: BO, title: 'Bo' }] });
  assert.deepEqual(win.__sb.getMembers('c-ann'), { members: [] });
  assert.deepEqual(win.__sb.getMembers('nope'), { error: 'conversation-not-found' });
});

test('pendingVerifications names the held chats and contacts, once each', () => {
  const win = fakeWindow({ verification: {
    g1: { type: 'PendingVerification', serviceIdsNeedingVerification: [ANN], byDistributionId: { d: { serviceIdsNeedingVerification: [ANN, BO] } } },
    'c-bo': { type: 'VerificationCanceled', canceledAt: 1 },
  } });
  assert.deepEqual(win.__sb.pendingVerifications(), [{
    conversationId: 'g1', title: 'Team',
    contacts: [{ serviceId: ANN, title: 'Ann Lee' }, { serviceId: BO, title: 'Bo' }],
  }]);
});

test('a change to the held sends raises a verification event', () => {
  const win = fakeWindow();
  win.__sbQueue.length = 0;
  for (const fn of win.subscribers) fn(); // nothing changed: no event
  assert.ok(!win.__sbQueue.some((e) => e.type === 'verification'));
  win.state = { ...win.state, conversations: { ...win.state.conversations, verificationDataByConversation: { g1: {} } } };
  for (const fn of win.subscribers) fn();
  assert.ok(win.__sbQueue.some((e) => e.type === 'verification'));
});

test('confirm and cancel call Signal\'s own dialog actions', async () => {
  const win = fakeWindow();
  const calls = [];
  win.reduxActions.conversations.verifyConversationsStoppingSend = async () => { calls.push('verify'); };
  win.reduxActions.conversations.cancelConversationVerification = () => { calls.push('cancel'); };
  assert.deepEqual(await win.__sb.confirmVerifications(), { ok: true });
  assert.deepEqual(win.__sb.cancelVerifications(), { ok: true });
  assert.deepEqual(calls, ['verify', 'cancel']);
});
