import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MEMBERS, memberLook, eyeShape, gaze } from '../ui/avatars.js';

const rect = { left: 0, top: 0, width: 100, height: 100 };
const eyeLine = rect.top + rect.height * 0.45;

test('avatars: Claude is the orange crab and Grok the blue jellyfish; unknown members get a blob', () => {
  assert.deepEqual(MEMBERS.claude, { kind: 'crab', color: '#d97757', eye: '#2a130c' });
  assert.deepEqual(MEMBERS.grok, { kind: 'jelly', color: '#7aa2f7', eye: '#d9ecff' });
  assert.equal(memberLook('gemini').kind, 'blob');
});

test('avatars: pill eyes change shape with the state', () => {
  assert.deepEqual(eyeShape('idle', false, 0), [6, 12]);
  assert.deepEqual(eyeShape('thinking', false, 0), [6, 8]);
  assert.deepEqual(eyeShape('thinking', false, 1), [6, 8 * 0.72]);
  assert.deepEqual(eyeShape('working', false, 0), [9, 4]);
  assert.deepEqual(eyeShape('waiting', false, 1), [7, 13]);
  assert.deepEqual(eyeShape('asleep', false, 0), [9, 1.6]);
});

test('avatars: a blink closes the eyes, except when already asleep', () => {
  assert.deepEqual(eyeShape('idle', true, 0), [6, 1.2]);
  assert.deepEqual(eyeShape('working', true, 1), [9, 1.2]);
  assert.deepEqual(eyeShape('asleep', true, 0), [9, 1.6]);
});

test('avatars: idle eyes follow the pointer, capped at the gaze limit', () => {
  const [dx, dy] = gaze('idle', 0, { x: 50 + 500, y: eyeLine }, rect);
  assert.equal(dx, 3.2); assert.equal(dy, 0);
  const [nx] = gaze('idle', 0, { x: 50 - 60, y: eyeLine }, rect);
  assert.ok(nx < 0 && nx > -3.2, 'a nearby pointer gives a smaller glance');
});

test('avatars: idle with no pointer wanders deterministically within the limits', () => {
  const a = gaze('idle', 1000, null, rect);
  assert.deepEqual(gaze('idle', 1000, null, rect), a);
  assert.ok(Math.abs(a[0]) <= 3.2 && Math.abs(a[1]) <= 2.6);
});

test('avatars: working eyes scan side to side, waiting looks at you, asleep is still', () => {
  assert.ok(gaze('working', 345, null, rect)[0] > 0);
  assert.ok(gaze('working', 1036, null, rect)[0] < 0);
  assert.deepEqual(gaze('waiting', 0, null, rect), [0, 2.6 * 0.6]);
  assert.deepEqual(gaze('asleep', 0, { x: 999, y: 999 }, rect), [0, 0]);
  assert.ok(gaze('thinking', 0, null, rect)[1] < 0, 'thinking looks up');
});
