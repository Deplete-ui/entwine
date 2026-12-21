// Model-written Markdown as HTML. Everything is escaped before any markup is built, and only web
// links become links. Pure functions (tested under Node).
import { esc } from './cards.js';

const LOCAL = new Set(['localhost', '127.0.0.1', '[::1]']); // a dev server the agent started
const FENCE = /^\s*(`{3,}|~{3,})([^`]*)$/;
const ITEM = /^\s?([-*]|\d+[.)])\s+(.*)/;
const RULE_ROW = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)+\|?\s*$/;

/** The address as the browser would open it, or null for anything but https (or http on this machine). */
function webUrl(s) {
  try { const u = new URL(s); return u.protocol === 'https:' || (u.protocol === 'http:' && LOCAL.has(u.hostname)) ? u.href : null; } catch { return null; }
}
const linkHtml = (url, html) => `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${html}</a>`;
const emphasis = (s) => esc(s)
  .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
  .replace(/(^|[\s(])_([^_]+)_(?=[\s).,:;]|$)/g, '$1<em>$2</em>')
  .replace(/(^|[\s(])\*([^*\s][^*]*)\*(?=[\s).,:;]|$)/g, '$1<em>$2</em>');

/** One line: code, links, bold and italics. Finished pieces are set aside, so nothing later changes what is inside them. */
export function inline(line) {
  const kept = [];
  const keep = (html) => `\u0000${kept.push(html) - 1}\u0000`;
  const back = (s) => s.replace(/\u0000(\d+)\u0000/g, (_, i) => back(kept[i]));
  return back(emphasis(String(line ?? '').replaceAll('\u0000', '')
    .replace(/(?<!`)(`+)(?!`)(.*?[^`])\1(?!`)/g, (_, _ticks, code) => keep(`<code>${esc(code.replace(/^ (.+) $/, '$1'))}</code>`))
    .replace(/\[([^\]]+)\]\(([^\s)\u0000]+)\)/g, (all, text, to) => {
      const url = webUrl(to);
      if (url) return keep(linkHtml(url, emphasis(text)));
      return /^[a-z][\w+.-]*:/i.test(to) && !/^[a-z]:[\\/]/i.test(to) ? all : keep(`<code>${esc(to)}</code>`); // a file of the project
    })
    .replace(/https?:\/\/[^\s<>"'`\u0000]+/g, (all) => {
      const shown = all.replace(/[.,;:!?)\]*_]+$/, ''); const url = webUrl(shown);
      return url ? keep(linkHtml(url, esc(shown))) + all.slice(shown.length) : all;
    })));
}

/** A table row's cells; a | inside code belongs to the code. */
const cells = (row) => row.trim().replace(/^\||\|$/g, '').match(/(?:`[^`]*`|\\\||[^|])+|(?<=\|)(?=\|)/g)?.map((c) => inline(c.trim().replaceAll('\\|', '|'))) ?? [];

export function md(text) {
  const L = String(text ?? '').replace(/[\r\0]/g, '').split('\n');
  let h = ''; let list = null; let para = [];
  const flushP = () => { if (para.length) { h += `<p>${para.map(inline).join('<br>')}</p>`; para = []; } };
  const flush = () => { flushP(); if (list) { h += `</${list}>`; list = null; } };
  for (let i = 0; i < L.length; i++) {
    const l = L[i]; let m;
    if ((m = FENCE.exec(l))) {
      flush();
      const indent = l.search(/\S/); const close = new RegExp(`^\\s*${m[1][0]}{${m[1].length},}\\s*$`); const code = [];
      while (++i < L.length && !close.test(L[i])) code.push(L[i].slice(Math.min(indent, L[i].search(/\S|$/))));
      h += `<pre><code>${esc(code.join('\n'))}</code></pre>`;
    } else if ((m = /^#{1,6}\s+(.*)/.exec(l))) { flush(); h += `<h4>${inline(m[1])}</h4>`; } else if (/^\s?([-*_])(\s*\1){2,}\s*$/.test(l)) { flush(); h += '<hr>'; } else if (l.includes('|') && RULE_ROW.test(L[i + 1] ?? '')) {
      flush();
      const row = (tag, r) => `<tr>${cells(r).map((c) => `<${tag}>${c}</${tag}>`).join('')}</tr>`;
      h += `<div class="table"><table><thead>${row('th', l)}</thead><tbody>`;
      for (i += 2; i < L.length && L[i].includes('|'); i++) h += row('td', L[i]);
      i--; h += '</tbody></table></div>';
    } else if ((m = ITEM.exec(l))) {
      flushP();
      const kind = /\d/.test(m[1]) ? 'ol' : 'ul';
      if (list !== kind) { flush(); const from = parseInt(m[1], 10); h += kind === 'ol' && from !== 1 ? `<ol start="${from}">` : `<${kind}>`; list = kind; }
      h += `<li>${inline(m[2])}`;
      while (/^\s{2,}\S/.test(L[i + 1] ?? '') && !FENCE.test(L[i + 1])) h += `<br>${inline(L[++i].trim().replace(/^([-*]|\d+[.)])\s+/, '· '))}`;
      h += '</li>';
    } else if ((m = /^>\s?(.*)/.exec(l))) { flush(); h += `<blockquote>${inline(m[1])}</blockquote>`; } else if (!l.trim()) flush(); else { if (list) flush(); para.push(l); }
  }
  flush();
  return h;
}
