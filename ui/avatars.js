// Member avatars: one family of small animated bots, one creature per model.
// Claude is an orange block critter (after the Claude Code mascot; kind "crab"), Grok a blue blocky "void jellyfish"; any other member gets a blob in the same style.
// Pill eyes change shape with the state; idle eyes follow the pointer. Body motion lives in style.css
// (classes .av.<kind>.<state>) and stops under prefers-reduced-motion. Built with createElementNS only:
// no innerHTML and no inline style attributes, so it runs under the app's strict CSP.

export const MEMBERS = {
  claude: { kind: 'crab', color: '#d97757', eye: '#2a130c' },
  grok: { kind: 'jelly', color: '#7aa2f7', eye: '#d9ecff' },
};
const FALLBACK = { kind: 'blob', color: '#9ece6a', eye: '#10210a' };
export const STATES = ['idle', 'thinking', 'working', 'waiting', 'asleep'];

const SHAPES = { idle: [6, 12], thinking: [6, 8], working: [9, 4], waiting: [7, 13], asleep: [9, 1.6] };
const GAZE_MAX = [3.2, 2.6];
const POINTER_FALLOFF = 240; // px: a pointer this far away gets the full glance
const EYES = { crab: { x: [40, 60], y: 47 }, jelly: { x: [40, 60], y: 42 }, blob: { x: [40, 60], y: 48 } };

/** The look of a member: its creature, body color and eye color. */
export function memberLook(member) {
  return MEMBERS[member] ?? FALLBACK;
}

/** Pill size [width, height] for one eye. Eye 1 is shorter while thinking (a quizzical look). */
export function eyeShape(state, blinking, eyeIndex) {
  const [w, h] = SHAPES[state] ?? SHAPES.idle;
  if (state === 'asleep') return [w, h];
  if (blinking) return [w, 1.2];
  return state === 'thinking' && eyeIndex === 1 ? [w, h * 0.72] : [w, h];
}

/** Where the eyes look, as an offset [dx, dy] in avatar units, for a state at time t (ms). */
export function gaze(state, t, pointer, rect) {
  const [gx, gy] = GAZE_MAX;
  switch (state) {
    case 'idle': {
      if (!pointer) return wander(t);
      const dx = pointer.x - (rect.left + rect.width / 2);
      const dy = pointer.y - (rect.top + rect.height * 0.45);
      const d = Math.hypot(dx, dy) || 1;
      const k = Math.min(1, d / POINTER_FALLOFF);
      return [(dx / d) * gx * k, (dy / d) * gy * k];
    }
    case 'thinking': return [gx * 0.55 + Math.cos(t / 800) * gx * 0.25, -gy];
    case 'working': return [Math.sin(t / 220) * gx, gy * 0.5];
    case 'waiting': return [0, gy * 0.6];
    default: return [0, 0];
  }
}

// A new glance every 2.5 s, chosen by a fixed hash of the time slot so it is repeatable.
function wander(t) {
  const slot = Math.floor(t / 2500);
  const r = (n) => { const v = Math.sin(slot * 12.9898 + n * 78.233) * 43758.5453; return v - Math.floor(v); };
  return [(r(1) * 2 - 1) * GAZE_MAX[0], (r(2) * 2 - 1) * GAZE_MAX[1]];
}

// --- drawing -------------------------------------------------------------------------------------

const NS = 'http://www.w3.org/2000/svg';
const el = (tag, attrs = {}, kids = []) => {
  const n = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  for (const k of kids) n.appendChild(k);
  return n;
};
const leg = (d) => el('path', { class: 'leg', d });
// Stubby block arms, after the Claude Code mascot: no pincers. The .pinch group keeps the
// arm animations (wave, tap, type) working on the nub.
const nub = (side) => el('g', { class: `arm ${side}` }, [
  el('g', { class: 'pinch' }, [el('rect', { class: 'shell', x: side === 'r' ? 74 : 12, y: 46, width: 14, height: 11, rx: 2.5 })]),
]);

function body(kind) {
  if (kind === 'crab') {
    // A blocky critter: wide square-ish body, nub arms, two pairs of short legs.
    return [
      el('g', {}, ['M31 68 v12', 'M40 68 v12', 'M60 68 v12', 'M69 68 v12'].map(leg)),
      nub('l'), nub('r'),
      el('rect', { class: 'shell glow', x: 24, y: 32, width: 52, height: 38, rx: 7 }),
    ];
  }
  if (kind === 'jelly') {
    // Blocky like the Claude critter: a squared-off dome, stepped pixel tentacles, square orbs.
    const tents = ['M32 62 v7 h-3 v7 h3 v6', 'M44 62 v8 h3 v7 h-3 v6', 'M56 62 v8 h-3 v7 h3 v6', 'M68 62 v7 h3 v7 h-3 v6'];
    return [
      el('g', {}, tents.map((d, i) => el('path', { class: i === 0 ? 'tent t1' : 'tent', d }))),
      el('g', { class: 'spin' }, [
        el('ellipse', { class: 'ring', cx: 50, cy: 46, rx: 40, ry: 12, transform: 'rotate(-14 50 46)' }),
        el('rect', { class: 'orb', x: 9, y: 49, width: 6, height: 6, rx: 1 }), el('rect', { class: 'orb', x: 86, y: 35, width: 4, height: 4, rx: 1 }),
      ]),
      el('path', { class: 'dome glow', d: 'M23 62 V40 Q23 23 40 23 H60 Q77 23 77 40 V62 Z' }),
      el('rect', { class: 'core', x: 33, y: 31, width: 34, height: 23, rx: 5 }),
      el('rect', { class: 'fx scan', x: 44, y: 88, width: 12, height: 3, rx: 1 }),
    ];
  }
  return [el('rect', { class: 'shell glow', x: 18, y: 24, width: 64, height: 56, rx: 22 })];
}

function effects() {
  const text = (x, y, s) => { const t = el('text', { x, y }); t.textContent = s; return t; };
  return [
    el('g', { class: 'fx dots' }, [el('circle', { cx: 76, cy: 16, r: 2.5 }), el('circle', { cx: 82, cy: 10, r: 3.2 }), el('circle', { cx: 89, cy: 3, r: 4 })]),
    el('g', { class: 'fx sparks' }, [text(8, 26, '{ }'), text(78, 22, '</>'), text(46, 10, ';')]),
    el('g', { class: 'fx ask' }, [el('circle', { cx: 82, cy: 12, r: 9 }), text(79.5, 16.5, '!')]),
    el('g', { class: 'fx zz' }, [text(72, 16, 'Z'), text(82, 8, 'z')]),
  ];
}

// --- the shared animation loop -------------------------------------------------------------------

const live = new Set();
let pointer = null;
let frameId = 0;
let motionQuery;
const reduced = () => Boolean((motionQuery ??= globalThis.matchMedia?.('(prefers-reduced-motion: reduce)'))?.matches);

// All layout reads first, then all writes: interleaving them would force a layout per avatar per frame.
function tick(t) {
  const still = reduced();
  const rects = [...live].map((a) => a.measure(still));
  [...live].forEach((a, i) => a.step(t, rects[i], still));
  frameId = live.size ? requestAnimationFrame(tick) : 0;
}

function track(a) {
  if (!live.size) {
    globalThis.addEventListener?.('pointermove', onPointer, { passive: true });
    frameId = requestAnimationFrame(tick);
  }
  live.add(a);
}

function untrack(a) {
  live.delete(a);
  if (!live.size) {
    globalThis.removeEventListener?.('pointermove', onPointer);
    if (frameId) cancelAnimationFrame(frameId);
    frameId = 0;
  }
}

function onPointer(e) { pointer = { x: e.clientX, y: e.clientY }; }

/**
 * An avatar for a member. Call setState as the member's lane changes; destroy when removed.
 * live: false draws the eyes once and leaves them (CSS still animates the body): for the many small
 * avatars in a transcript, so the per-frame loop only runs for the few that matter.
 */
export function createAvatar(member, { size = 32, state = 'idle', live: animated = true } = {}) {
  const look = memberLook(member);
  const spot = EYES[look.kind];
  const eyes = spot.x.map(() => el('rect', { class: 'e' }));
  const svg = el('svg', { viewBox: '0 0 100 100', width: size, height: size, class: `av ${look.kind} ${state}`, role: 'img', 'aria-label': `${member} (${state})` }, [
    el('g', { class: 'bodyg' }, [...body(look.kind), el('g', { class: 'eyes' }, eyes)]),
    ...effects(),
  ]);
  svg.style.setProperty('--c', look.color);
  svg.style.setProperty('--eye', look.eye);

  let current = STATES.includes(state) ? state : 'idle';
  let x = 0; let y = 0; let w = 6; let h = 12; let blinkUntil = 0; let nextBlink = 0;
  const avatar = {
    el: svg,
    setState(s) {
      if (!STATES.includes(s) || s === current) return;
      svg.classList.replace(current, s);
      svg.setAttribute('aria-label', `${member} (${s})`);
      current = s;
    },
    destroy() { untrack(avatar); svg.remove(); },
    /** The avatar's box, only when its eyes follow the pointer this frame (the one state that needs it). */
    measure(still) {
      return !still && current === 'idle' && pointer ? svg.getBoundingClientRect() : null;
    },
    step(t, rect, still, snap = false) {
      if (!snap && t > nextBlink) { blinkUntil = t + 130; nextBlink = t + 1800 + Math.random() * 4200; }
      const [tx, ty] = still ? [0, 0] : gaze(current, t, rect ? pointer : null, rect);
      const k = snap ? 1 : current === 'working' ? 0.35 : 0.16;
      x += (tx - x) * k; y += (ty - y) * k;
      const blink = !snap && !still && t < blinkUntil;
      const [tw, th] = eyeShape(current, blink, 0);
      w += (tw - w) * (snap ? 1 : 0.25); h += (th - h) * (snap ? 1 : 0.35); // ease toward the target shape
      eyes.forEach((eye, i) => {
        const eh = h * (eyeShape(current, blink, i)[1] / th); // eye 1 keeps its ratio (shorter while thinking)
        const cx = spot.x[i] + x; const cy = spot.y + y;
        eye.setAttribute('x', (cx - w / 2).toFixed(2)); eye.setAttribute('y', (cy - eh / 2).toFixed(2));
        eye.setAttribute('width', w.toFixed(2)); eye.setAttribute('height', eh.toFixed(2));
        eye.setAttribute('rx', (Math.min(w, eh) / 2).toFixed(2));
      });
    },
  };
  if (animated) track(avatar);
  else avatar.step(0, null, true, true); // eyes drawn once, at rest
  return avatar;
}
