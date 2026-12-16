// The real OS keychain, round-tripped with a throwaway account under entwine's service. Not part of
// `npm test`: it writes to the keychain of whoever runs it. CI runs it on a macOS runner.
// Run: ENTWINE_LIVE_KEYCHAIN=1 node --test live/keychain.live.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Keychain } from '../src/keychain.mjs';

const off = process.env.ENTWINE_LIVE_KEYCHAIN !== '1' && 'set ENTWINE_LIVE_KEYCHAIN=1 (writes to the real keychain)';
const account = `live-test-${process.pid}-${Date.now()}`;
const secret = `xai-livetest-${'0123456789abcdef'.repeat(3)} with "quotes" and \\ slash`;

test('keychain: a real set, get and delete round-trip with a throwaway account', { skip: off }, () => {
  const kc = new Keychain();
  assert.equal(kc.unavailable(), null);
  try {
    assert.equal(kc.get(account), null, 'nothing there before');
    kc.set(account, secret);
    assert.equal(kc.get(account), secret);
    kc.set(account, `${secret}-2`);
    assert.equal(kc.get(account), `${secret}-2`, 'a second set replaces the first');
  } finally {
    kc.delete(account);
  }
  assert.equal(kc.get(account), null, 'gone after delete');
});
