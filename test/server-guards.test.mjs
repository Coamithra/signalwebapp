// The server's input and caller checks, kept out of src/server.js (which
// listens on import) so they can be tested: src/body-ranges.js validates the
// bodyRanges a send or edit hands to Signal, src/request-guard.js decides who
// may call the API at all.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeBodyRanges, MENTION_PLACEHOLDER as P, SEND_MAX_BODY_RANGES } from '../src/body-ranges.js';
import { rejectRequest } from '../src/request-guard.js';

const ACI = '15add3ef-e4bf-4ea1-8a03-6883f2e856f2';

test('style ranges pass through; malformed ones drop themselves', () => {
  const text = 'hello world';
  assert.deepEqual(sanitizeBodyRanges([
    { start: 0, length: 5, style: 1 },
    null,
    { start: 0, length: 5, style: 9 },
    { start: 8, length: 9, style: 2 },
    { start: -1, length: 2, style: 2 },
    { start: '6', length: '5', style: '4', extra: 'x' },
  ], text), [{ start: 0, length: 5, style: 1 }, { start: 6, length: 5, style: 4 }]);
  assert.deepEqual(sanitizeBodyRanges('nope', text), []);
});

test('a mention must cover one placeholder and name a real ACI', () => {
  const text = `hi ${P} and ${P}`;
  const ok = { start: 3, length: 1, mentionAci: ACI.toUpperCase(), replacementText: 'Ann' };
  assert.deepEqual(sanitizeBodyRanges([ok], text),
    [{ start: 3, length: 1, mentionAci: ACI, replacementText: 'Ann' }]);
  // Not on a placeholder, longer than one char, a junk ACI, a duplicate.
  assert.deepEqual(sanitizeBodyRanges([
    { ...ok, start: 0 },
    { ...ok, length: 2 },
    { ...ok, mentionAci: 'not-an-aci' },
    { ...ok, mentionAci: 42 },
  ], text), []);
  assert.equal(sanitizeBodyRanges([ok, ok], text).length, 1);
  // replacementText is optional and capped.
  const bare = sanitizeBodyRanges([{ start: 9, length: 1, mentionAci: ACI }], text)[0];
  assert.equal(bare.replacementText, '');
  const long = sanitizeBodyRanges([{ ...ok, replacementText: 'x'.repeat(1000) }], text)[0];
  assert.equal(long.replacementText.length, 256);
});

test('sanitizeBodyRanges caps the count', () => {
  const ranges = Array.from({ length: SEND_MAX_BODY_RANGES + 10 }, () => ({ start: 0, length: 1, style: 1 }));
  assert.equal(sanitizeBodyRanges(ranges, 'x').length, SEND_MAX_BODY_RANGES);
});

const req = (over) => ({ method: 'POST', host: '127.0.0.1:7700', ...over });

test('the app itself and non-browser clients may write', () => {
  assert.equal(rejectRequest(req({ origin: 'http://127.0.0.1:7700', secFetchSite: 'same-origin' }), 7700), null);
  assert.equal(rejectRequest(req({ host: 'localhost:7700', origin: 'http://localhost:7700' }), 7700), null);
  assert.equal(rejectRequest(req({}), 7700), null); // curl: no Origin, no Sec-Fetch-Site
  assert.equal(rejectRequest(req({ method: 'GET', origin: 'https://evil.example' }), 7700), null);
});

test('another site may not write, and a rebinding Host is refused outright', () => {
  assert.equal(rejectRequest(req({ origin: 'https://evil.example', secFetchSite: 'cross-site' }), 7700), 'cross-site');
  assert.equal(rejectRequest(req({ secFetchSite: 'same-site' }), 7700), 'cross-site');
  assert.equal(rejectRequest(req({ origin: 'https://evil.example' }), 7700), 'cross-site');
  assert.equal(rejectRequest(req({ origin: 'null' }), 7700), 'cross-site');
  assert.equal(rejectRequest(req({ origin: 'http://127.0.0.1:7800' }), 7700), 'cross-site'); // another checkout's server
  assert.equal(rejectRequest(req({ method: 'GET', host: 'evil.example:7700' }), 7700), 'bad-host');
  assert.equal(rejectRequest(req({ host: undefined }), 7700), 'bad-host');
});
