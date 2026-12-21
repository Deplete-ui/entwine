// Splits a command line into the programs it runs, by the rules of the shell that will run it
// (sh, cmd or powershell), for Auto to judge (autopilot.mjs). It never guesses: anything whose
// meaning depends on running it (substitutions, variables, functions) is a `problem`, and the
// caller asks the user instead.

const VARIABLE = 'it uses a variable or substitution entwine can\'t read ahead of time';
const GROUP = 'it uses shell syntax entwine can\'t read ahead of time';
const UNCLOSED = 'entwine can\'t read it: a quote is never closed';
const HERE_DOC = 'it uses a here-document, which entwine can\'t read';
const MAX_WORDS = 64; // out of one {a,b} word

// {a,b} is held in a word as these marks until the word ends, so a quoted brace stays a brace
const [OPEN, CLOSE, COMMA] = ['\x01', '\x02', '\x03'];
const BRACES = /\{([\w./@+-]*(?:,[\w./@+-]*)+)\}/y;
const HERE = /<<(-?)[ \t]*(?:(['"])([\w.-]+)\2|([\w.-]+))(?=[\s;&|<>]|$)/y;
/** Variables with a value that is known, or can't matter: an exit code, $true, $null. */
const KNOWN = { sh: /\$\?/y, powershell: /\$(?:\?|(?:true|false|null|LASTEXITCODE)\b(?![:.[]))/iy };
const at = (re, s, i) => { re.lastIndex = i; return re.exec(s); };

/** src/{a,b}.js → src/a.js, src/b.js, as sh does. */
function braced(word) {
  const m = /^([^\x01]*)\x01([^\x02]*)\x02([^]*)$/.exec(word);
  return m ? m[2].split(COMMA).flatMap((part) => braced(m[1] + part + m[3])) : [word];
}

class Unreadable extends Error {}

/**
 * `{ segments, problem }`. A segment is one program: `{ words: [string], redirects: [{ op, target }], next }`,
 * quotes removed; `next` is what joins it to the one after (&&, ||, |, &, ; or null). Some also have
 * `grouped` (inside parentheses or braces), `input` ({ text, exact }: its here-document) and
 * `value` (PowerShell: it starts with a string, which it prints rather than runs).
 * Redirects to another descriptor (2>&1) are left out: they touch no file.
 */
export function splitCommand(command, shell = 'sh') {
  try {
    return { segments: split(String(command), shell), problem: null };
  } catch (err) {
    if (err instanceof Unreadable) return { segments: [], problem: err.message };
    throw err;
  }
}

/** "$(cat <<'EOF' … EOF)", how agents write a long commit message: with a quoted tag, nothing in it is expanded. */
function quotedText(s, at) {
  const m = /^\$\(cat <<\s?(['"])(\w+)\1[ \t]*\n([\s\S]*?\n)??\2\n\s*\)/.exec(s.slice(at));
  return m && !(m[3] ?? '').split('\n').includes(m[2]) ? { text: m[3] ?? '', end: at + m[0].length - 1 } : null;
}

function split(s, shell) {
  const cmd = shell === 'cmd'; const ps = shell === 'powershell'; const sh = !cmd && !ps;
  const segments = [];
  const fresh = () => ({ words: [], redirects: [], next: null });
  let seg = fresh();
  let word = null; let quotedWord = false; let redirect = null;
  const groups = []; // the closing character of each ( or { still open
  let waiting = []; // here-documents whose text starts on the next line
  const doubles = ps ? /["\u201c-\u201e]/ : /"/; // PowerShell takes curly quotes for quotes
  const singles = ps ? /['\u2018-\u201b]/ : /'/;

  const endWord = () => {
    if (word === null) return;
    if (redirect) { seg.redirects.push({ op: redirect, target: word }); redirect = null; } else seg.words.push(...(word.includes(OPEN) ? braced(word) : [word]));
    if (seg.words.length > MAX_WORDS && word.includes(OPEN)) throw new Unreadable(GROUP);
    word = null; quotedWord = false;
  };
  const endSegment = (next = null) => {
    endWord();
    if (redirect) throw new Unreadable(GROUP);
    if (seg.words.length || seg.redirects.length) segments.push({ ...seg, next, ...(groups.length ? { grouped: true } : {}) });
    seg = fresh();
  };
  const atStart = () => word === null && !seg.words.length && !seg.redirects.length && !redirect;
  /** The text of each waiting here-document, read from the line after `i` (a line's end); returns the last line's end. */
  const readHereDocs = (i) => {
    for (const doc of waiting) {
      const lines = [];
      for (;;) {
        if (i >= s.length) throw new Unreadable(HERE_DOC); // never closed
        const end = s.indexOf('\n', i + 1); const stop = end < 0 ? s.length : end;
        const line = doc.dash ? s.slice(i + 1, stop).replace(/^\t+/, '') : s.slice(i + 1, stop);
        i = stop;
        if (line === doc.tag) break;
        lines.push(line);
      }
      const text = lines.join('\n');
      if (!doc.quoted && /\$\(|`/.test(text)) throw new Unreadable(VARIABLE); // it runs what is inside
      doc.input.text = text;
      doc.input.exact = doc.quoted || !/[$\\]/.test(text);
    }
    waiting = [];
    return i;
  };
  const add = (c) => { word = (word ?? '') + c; };
  const expands = (i) => /[\w({?!@#*$'"-]/.test(s[i + 1] ?? ''); // $x, $(, ${, $?…; a lone $ is just a character

  if (cmd && /%[^%\s]+%/.test(s)) throw new Unreadable(VARIABLE);
  if (/[\0-\x03]/.test(s)) throw new Unreadable(GROUP);

  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\n' || c === '\r') {
      if (cmd) throw new Unreadable(GROUP);
      endSegment(';');
      if (c === '\n' && waiting.length) i = readHereDocs(i);
      continue;
    }
    if (/\s/.test(c)) { endWord(); continue; }

    if (ps && atStart() && (singles.test(c) || doubles.test(c)) && !seg.called) seg.value = true;
    if (!cmd && singles.test(c)) {
      const length = s.slice(i + 1).search(singles);
      if (length < 0) throw new Unreadable(UNCLOSED);
      add(s.slice(i + 1, i + 1 + length)); quotedWord = true; i += length + 1;
      continue;
    }
    if (doubles.test(c)) {
      add(''); quotedWord = true;
      for (i++; ; i++) {
        if (i >= s.length) throw new Unreadable(UNCLOSED);
        if (doubles.test(s[i])) break;
        if (!cmd && s[i] === '`') throw new Unreadable(VARIABLE);
        const text = sh && s[i] === '$' ? quotedText(s, i) : null;
        if (text) { add(text.text); i = text.end; continue; }
        if (sh && s[i] === '$' && /[1-9]/.test(s[i + 1] ?? '')) { i++; continue; } // an agent's command has no arguments, so $1 is empty
        const known = s[i] === '$' && KNOWN[shell] ? at(KNOWN[shell], s, i) : null;
        if (known) { add(sh ? '0' : known[0]); i += known[0].length - 1; continue; }
        if (!cmd && s[i] === '$' && s[i + 1] !== '"' && expands(i)) throw new Unreadable(VARIABLE);
        if (sh && s[i] === '\\' && /["\\$`]/.test(s[i + 1] ?? '')) { add(s[++i]); continue; }
        add(s[i]);
      }
      continue;
    }
    if (cmd && c === '^') throw new Unreadable(GROUP);
    if (!cmd && c === '`') throw new Unreadable(VARIABLE);
    const known = c === '$' && KNOWN[shell] ? at(KNOWN[shell], s, i) : null;
    if (known && ps && atStart() && !seg.called) seg.value = true;
    if (known) { add(sh ? '0' : known[0]); i += known[0].length - 1; continue; }
    if (!cmd && c === '$' && expands(i)) throw new Unreadable(VARIABLE);
    if (sh && c === '\\') {
      if (i + 1 >= s.length) throw new Unreadable(GROUP);
      if (s[i + 1] === '\n') { i++; continue; } // a continued line
      add(s[++i]); quotedWord = true;
      continue;
    }
    if (sh && atStart() && ((c === '(' && s[i + 1] !== '(') || (c === '{' && /\s/.test(s[i + 1] ?? '')))) { groups.push(c === '(' ? ')' : '}'); continue; }
    if (sh && c === groups.at(-1) && (c === ')' || atStart())) { endSegment(';'); groups.pop(); continue; }
    if (c === '(' || c === ')') throw new Unreadable(GROUP);
    if (!cmd && (c === '{' || c === '}')) {
      if (sh && c === '{' && s[i + 1] === '}' && word === null) { add('{}'); i++; continue; } // find's placeholder
      const list = sh && seg.words.length && !redirect ? at(BRACES, s, i) : null; // never a program's name or a redirect's target
      if (!list || (word?.split(OPEN).length ?? 0) > 3) throw new Unreadable(GROUP);
      add(OPEN + list[1].replaceAll(',', COMMA) + CLOSE); i += list[0].length - 1;
      continue;
    }
    if (ps && word === null && (c === '@' || c === '[')) throw new Unreadable(GROUP);
    if (ps && word === null && /[\u2013-\u2015]/.test(c)) { add('-'); continue; } // PowerShell takes long dashes for a parameter's dash
    if (c === '#' && !cmd && word === null) { while (i + 1 < s.length && s[i + 1] !== '\n') i++; continue; }

    if (c === '<') {
      if (s[i + 1] === '<') {
        const doc = sh ? at(HERE, s, i) : null;
        if (!doc) throw new Unreadable(HERE_DOC);
        endWord();
        seg.input = { text: '', exact: false };
        waiting.push({ input: seg.input, dash: Boolean(doc[1]), quoted: Boolean(doc[2]), tag: doc[3] ?? doc[4] });
        i += doc[0].length - 1;
        continue;
      }
      endWord(); redirect = '<';
      continue;
    }
    if (c === '>' || (sh && c === '&' && s[i + 1] === '>')) {
      if (c === '&') i++;
      if (word !== null && !quotedWord && /^(\d|\*|1\d)$/.test(word)) word = null; // the descriptor in 2>
      endWord();
      if (redirect) throw new Unreadable(GROUP);
      let op = '>';
      if (s[i + 1] === '>') { op = '>>'; i++; } else if (s[i + 1] === '|' && sh) i++;
      if (s[i + 1] === '&' && /[0-9-]/.test(s[i + 2] ?? '')) { i += 2; continue; } // 2>&1
      redirect = op;
      continue;
    }
    if (c === '|' || c === '&' || (c === ';' && !cmd)) {
      if (ps && c === '&' && s[i + 1] !== '&' && atStart()) { seg.called = true; continue; } // & "a program"
      const twice = c !== ';' && s[i + 1] === c;
      endSegment(twice ? c + c : c);
      if (twice || (c === '|' && s[i + 1] === '&')) i++; // |& pipes both outputs
      continue;
    }
    add(c);
  }
  if (groups.length || waiting.length) throw new Unreadable(waiting.length ? HERE_DOC : GROUP);
  endSegment();
  return segments;
}
