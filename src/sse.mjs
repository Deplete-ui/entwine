// Minimal, allocation-light Server-Sent Events parser.
// Feeds on arbitrary chunk boundaries; yields the `data` payload of each event.
export async function* parseSSE(byteStream) {
  const decoder = new TextDecoder();
  let buf = '';
  for await (const chunk of byteStream) {
    buf += decoder.decode(chunk, { stream: true });
    let idx;
    // Events are separated by a blank line (\n\n or \r\n\r\n).
    while ((idx = buf.search(/\r?\n\r?\n/)) !== -1) {
      const raw = buf.slice(0, idx);
      buf = buf.slice(idx + buf.slice(idx).match(/^\r?\n\r?\n/)[0].length);
      const data = raw
        .split(/\r?\n/)
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).replace(/^ /, ''))
        .join('\n');
      if (data) yield data;
    }
  }
  buf += decoder.decode();
  const tail = buf.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, '')).join('\n');
  if (tail) yield tail;
}
