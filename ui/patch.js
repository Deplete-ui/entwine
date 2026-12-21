// Redraw a list without throwing away what the reader is doing in it: rows whose HTML did not
// change are left alone, so text stays selected and opened details stay open while an agent works.
const drawn = new WeakMap(); // element -> what its rows belong to, and the HTML each was made from

/** `key` names what the rows belong to (a thread): another one's rows start fresh. */
export function patch(el, html, key) {
  if (drawn.get(el)?.key !== key) { el.replaceChildren(); drawn.delete(el); }
  const next = document.createElement('template');
  next.innerHTML = html;
  const fresh = [...next.content.children]; const now = fresh.map((n) => n.outerHTML);
  const before = drawn.get(el)?.rows ?? [];
  const old = [...el.children];
  fresh.forEach((node, i) => {
    if (!old[i]) { el.append(node); return; }
    if (before[i] === now[i]) return;
    const open = details(old[i]).map((d) => d.open);
    details(node).forEach((d, k) => { if (open[k]) d.open = true; });
    old[i].replaceWith(node);
  });
  for (const extra of old.slice(fresh.length)) extra.remove();
  drawn.set(el, { key, rows: now });
}
const details = (n) => [...(n.matches('details') ? [n] : []), ...n.querySelectorAll('details')];
