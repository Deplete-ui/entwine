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

// ---- the animation loop, against a tiny DOM stub -------------------------------------------
function stubDom() {
  const frames = []; let rects = 0;
  const node = () => {
    const attrs = {}; const kids = [];
    return {
      attrs, kids, setAttribute: (k, v) => { attrs[k] = String(v); }, appendChild: (k) => { kids.push(k); }, remove() {},
      style: { setProperty() {} }, classList: { replace() {} },
      getBoundingClientRect: () => { rects++; return { left: 0, top: 0, width: 40, height: 40 }; },
    };
  };
  globalThis.document = { createElementNS: () => node() };
  globalThis.requestAnimationFrame = (fn) => { frames.push(fn); return frames.length; };
  globalThis.cancelAnimationFrame = () => {};
  globalThis.matchMedia = () => ({ matches: false });
  return { frames, rects: () => rects };
}

test('avatars: a static avatar is drawn once with its eyes open and never joins the animation loop', async () => {
  const dom = stubDom();
  const { createAvatar } = await import('../ui/avatars.js');
  const before = dom.frames.length;
  const a = createAvatar('claude', { size: 24, live: false });
  assert.equal(dom.frames.length, before, 'no frame requested');
  const eyes = []; const walk = (n) => { if (n.attrs.class === 'e') eyes.push(n); n.kids.forEach(walk); }; walk(a.el);
  assert.equal(eyes.length, 2);
  for (const e of eyes) assert.deepEqual([e.attrs.width, e.attrs.height], ['6.00', '12.00'], 'idle eyes, fully open');
  a.destroy();
});

test('avatars: a frame measures layout only for avatars whose eyes follow the pointer', async () => {
  const dom = stubDom();
  const { createAvatar } = await import('../ui/avatars.js');
  const working = [1, 2, 3].map(() => createAvatar('grok', { state: 'working' }));
  const tick = dom.frames.at(-1);
  const r0 = dom.rects();
  tick(1000);
  assert.equal(dom.rects() - r0, 0, 'working eyes scan on their own: no layout read');
  for (const a of working) a.destroy();
});
