// The lines of a .env file as the rows the chat's .env panel edits, and back again without loss: a line nobody
// touched is written back exactly as it was, and only an edited or added variable is written afresh as KEY=value.
(function () {
  const VAR = /^\s*(export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=(.*)$/;
  // a quoted value that doesn't close on its own line runs on over the next lines, which rows can't show
  const OPEN = /^\s*("(?:[^"\\]|\\.)*|'[^']*)$/;

  function parse(text) {
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    const lines = text.split(/\r?\n/);
    const finalNewline = lines.length > 1 && lines[lines.length - 1] === '';
    if (finalNewline || text === '') lines.pop();
    let multiline = false;
    const rows = lines.map(line => {
      const m = VAR.exec(line);
      if (!m) return { kind: line.trim() === '' ? 'blank' : line.trim().startsWith('#') ? 'comment' : 'other', line };
      if (OPEN.test(m[3])) multiline = true;
      return { kind: 'var', line, exported: !!m[1], key: m[2], value: m[3], key0: m[2], value0: m[3] };
    });
    return { rows, eol, finalNewline: finalNewline || text === '', multiline };
  }

  function serialize(doc) {
    const out = doc.rows.filter(r => !r.removed).map(r =>
      r.kind !== 'var' || (r.line !== undefined && r.key === r.key0 && r.value === r.value0) ? r.line : `${r.exported ? 'export ' : ''}${r.key}=${r.value}`);
    return out.join(doc.eol) + (doc.finalNewline && out.length ? doc.eol : '');
  }

  globalThis.EnvLines = { parse, serialize };
})();
