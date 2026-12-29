// A small shell parser for the rules hook. It does not run anything; it splits a command line into simple commands so
// each one can be judged on its own. Agents' commands run in zsh, and in bash when they ask for it: where the two read a
// command differently, or where this parser can't be sure how either reads it, it gives up with an error and the rules
// refuse the command. An agent can always write the command more plainly.

export interface Redirect { op: string; target: string; fd?: number }
/** A heredoc a command reads: its body, and whether its delimiter was quoted (<<'EOF'), which keeps the shell from expanding $ and ` in it. */
export interface Heredoc { delim: string; quoted: boolean; body: string; fd?: number }
export interface Segment {
  words: string[];
  redirects: Redirect[];
  /** The operators between the previous command and this one, in order: '' for the first, '|' for a pipe, '&&', ';', '\n', '(' and so on. */
  joined?: string;
  heredocs?: Heredoc[];
  /** The words written with $'…' quoting, as they read once its escapes are decoded. */
  ansiC?: string[];
  /** The words in which the shell expands something as it runs the command: a variable, a substitution, arithmetic, a pattern or brace list. */
  expanded?: string[];
}
export interface ParseOptions {
  /**
   * The text is a command string bash runs (bash -c, sh -c), not zsh. bash 3.2 reads no heredocs inside $( ), and
   * where it ends one over several lines is more than the parser models, so such a $( ) is refused.
   */
  bash?: boolean;
}
export interface ParsedShell {
  segments: Segment[];
  /** Bodies of $(...), `...`, <(...) and >(...), parsed separately by the caller; also those in an unquoted heredoc's body. */
  substitutions: string[];
  /** For each substitution, the index of the segment it is part of. */
  owners?: number[];
  /** Set when the command could not be split reliably (unclosed quote, a form bash and zsh read differently, etc). */
  error?: string;
}

const SUBST_MARK = '\u0000SUBST';
const subst = (i: number) => `${SUBST_MARK}${i}\u0000`;

class Unreadable extends Error {}
function unreadable(why: string): never { throw new Unreadable(why); }

// What costs the parser most, so a line built for it would stall whoever waits on it, and no command that isn't built for it goes
// this far. How deep $( ), ${…} and $(( )) nest: it scans what's left of the line for each level, and a $(( that turns out to be a
// $( ) reads it twice. How many (( there are: each can scan the rest of the line. And a run with no blank: each = or [ in it looks
// back over the whole run
const MAX_NESTING = 10, MAX_ARITHMETIC = 64, MAX_RUN = 16_000;
let nesting = 0;
function deeper<T>(read: () => T): T {
  if (nesting >= MAX_NESTING) unreadable(`more than ${MAX_NESTING} levels of $( ), \${…} or $(( )): put the commands in a script`);
  nesting++;
  try { return read(); } finally { nesting--; }
}

// words that can stand before a command: the word after them is a command
const LEADING = new Set(['!', 'if', 'then', 'else', 'elif', 'do', 'while', 'until', 'time']);
const FUNCTION = 'a function definition: define functions in a script in your worktree';

// the escapes of $'…' that bash and zsh read alike; octal and \x are read apart, and every other one is refused
const ANSI_ESCAPES: Record<string, string> = { a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '\\': '\\', "'": "'", '"': '"', '?': '?' };

export function parseShell(input: string, opts: ParseOptions = {}): ParsedShell {
  const out: ParsedShell = { segments: [], substitutions: [], owners: [] };
  try {
    if (input.split('((').length > MAX_ARITHMETIC) unreadable(`more than ${MAX_ARITHMETIC} (( in one line: put the commands in a script`);
    if (input.split(/\s/).some(run => run.length > MAX_RUN)) unreadable(`more than ${MAX_RUN} characters with no blank: put the commands in a script`);
    lex(input, 0, false, out, opts);
  } catch (e) {
    if (e instanceof Unreadable) return { segments: out.segments, substitutions: out.substitutions, error: e.message };
    throw e;
  }
  return out;
}

/**
 * Reads the commands in input from start. Nested, it reads the inside of $(…), <(…) or >(…) and returns the index of
 * the ) that closes it; otherwise it reads to the end. Segments and substitutions go into `into`.
 */
function lex(input: string, start: number, nested: boolean, into: ParsedShell, opts: ParseOptions): number {
  const { segments, substitutions } = into;
  const owners = into.owners!;
  const n = input.length;
  let words: string[] = [];
  let redirects: Redirect[] = [];
  let heredocs: Heredoc[] = [];
  let ansiC: string[] = [];
  let expanded: string[] = [];
  let word = '';
  let inWord = false;
  // whether any of the word was quoted or escaped: a quoted heredoc delimiter keeps its body as written
  let quoted = false;
  // whether any of the word was $'…'
  let ansi = false;
  // whether the shell expands anything in the word: a variable, a substitution, arithmetic, a pattern or brace list
  let expands = false;
  // the case statements around: reading the word after case, the in after it, a pattern list up to its ), or an item's
  // commands up to ;; or esac. Patterns are matched, not run, so they are no command
  const cases: ('subject' | 'in' | 'pattern' | 'body')[] = [];
  // in a pattern list, before its first pattern: where a ( may open it and esac ends the case
  let patternFresh = false;
  const inCase = () => cases[cases.length - 1];
  let joined = '';
  let pending: { op: string; fd?: number } | null = null;
  // heredocs whose bodies start after the next newline, with the segment each belongs to
  const docs: { h: Heredoc; strip: boolean; owner: number }[] = [];
  // subshells opened inside a nested read: the ) that closes the substitution is the one at depth 0
  let depth = 0;
  // a [[ … ]] or (( … )) that ends its command: in zsh a command after it on the same line runs as its body
  let sealed = '';
  let i = start;

  const addSubstitution = (body: string, owner = segments.length) => { substitutions.push(body); owners.push(owner); return subst(substitutions.length - 1); };
  const sink = (owner?: number): Sink => ({ add: body => addSubstitution(body, owner), count: () => substitutions.length, drop: k => { substitutions.length = owners.length = k; } });
  const read = readers(input, sink(), opts);

  // how many of the words so far can stand before a command, so a long run of them is walked once
  let leading = 0;
  const atCommand = () => {
    while (leading < words.length && LEADING.has(words[leading])) leading++;
    return leading === words.length;
  };
  const endWord = () => {
    if (!inWord) return;
    if (subscriptCode(word)) unreadable('a subscript with $( ), ` or a substitution in it (NAME[…$(…)…]): zsh and bash run it again where the word names a variable, as in printf -v, read, let, declare and [[ … -eq … ]]; write the index plainly');
    const state = inCase();
    if (pending) {
      if (pending.op === '<<' || pending.op === '<<-') {
        // bash and zsh take the delimiter as written: $(…) or ` in it, or a newline, could end the body anywhere
        if (!word || hasSubstitution(word) || word.includes('\n')) unreadable('a heredoc delimiter the rules cannot read: use a plain word like EOF');
        const h: Heredoc = { delim: word, quoted, body: '', ...(pending.fd !== undefined ? { fd: pending.fd } : {}) };
        heredocs.push(h);
        docs.push({ h, strip: pending.op === '<<-', owner: segments.length });
      } else {
        redirects.push({ op: pending.op, target: word, ...(pending.fd !== undefined ? { fd: pending.fd } : {}) });
      }
      pending = null;
    } else if (state === 'pattern') {
      // a pattern is matched against, never run; esac where a pattern would start ends the case
      if (!quoted && patternFresh && word === 'esac') { cases.pop(); words.push(word); }
      patternFresh = false;
    } else if (state === 'subject') {
      words.push(word);
      cases[cases.length - 1] = 'in';
    } else if (state === 'in') {
      if (quoted || word !== 'in') unreadable("a case without in after its word, as zsh's short form has: write case … in … esac");
      words.push(word);
      cases[cases.length - 1] = 'pattern';
      patternFresh = true;
    } else if (!quoted && (word === '{' || word === '}')) {
      // grouping braces carry no command of their own, but only where a command starts: zsh's short forms put them
      // after a command (while [[ … ]] { … }, for x (a b) { … }) and run what is inside as that command's body
      const placed = word === '{' ? atCommand() && !(words.length === 0 && /\)$/.test(joined)) : words.length === 0;
      if (!placed) unreadable(`a ${word} the rules can't place; zsh's short forms (if [[ … ]] { … }, while … { … }, for … { … }) aren't read: write them with then, do and ;`);
    } else {
      if (sealed) unreadable(`a command after ${sealed} on the same line, zsh's short if or while: write if …; then …; fi`);
      if (!quoted && atCommand()) {
        if (word === 'function') unreadable(FUNCTION);
        if (word === 'coproc') unreadable('coproc runs its command in the background with a pipe the rules cannot follow');
        if (word === 'repeat') unreadable("zsh's repeat: write a for loop");
        if (word === '-') unreadable("zsh's - precommand: write the command on its own");
        // bash 3.2 can't read a case inside $(…) and zsh can, and its patterns' ) would close the $( here
        if (nested && word === 'case') unreadable('a case inside $(…): put it in a script, or outside the $( )');
        if (word === 'case' || (word === 'esac' && state === 'body')) {
          // after a redirect bash runs case as a command named case, and zsh refuses it
          if (redirects.length || heredocs.length) unreadable(`a redirect before ${word}, which bash takes for a command's name: put the redirect after esac`);
          if (word === 'case') cases.push('subject'); else cases.pop();
        }
      }
      words.push(word);
      if (ansi) ansiC.push(word);
      if (expands) expanded.push(word);
      if (!quoted && word === ']]' && !atCommand() && words[leading] === '[[') sealed = '[[ … ]]';
    }
    word = '';
    inWord = false;
    quoted = false;
    ansi = false;
    expands = false;
  };
  const endSegment = () => {
    endWord();
    if (pending) unreadable('a redirect without a target');
    if (words.length || redirects.length || heredocs.length) {
      segments.push({ words, redirects, joined, ...(heredocs.length ? { heredocs } : {}), ...(ansiC.length ? { ansiC } : {}), ...(expanded.length ? { expanded } : {}) });
      joined = '';
    }
    words = [];
    leading = 0;
    redirects = [];
    heredocs = [];
    ansiC = [];
    expanded = [];
    sealed = '';
  };
  /** Adds what input[from, to) reads as to the current word; expansion, that the shell expands something in it. */
  const take = (from: number, to: number, text: string, expansion = false) => {
    // a heredoc's body starts after the line that opened it; a quote or $( ) running past that line ends it somewhere the rules can't be sure of
    if (docs.length && input.slice(from, to).includes('\n')) unreadable('a heredoc whose line goes on inside quotes or $( ): start the heredoc after them');
    word += text;
    inWord = true;
    if (expansion) expands = true;
    i = to;
  };
  // heredoc bodies follow the line that opened them
  const readBodies = () => {
    for (const { h, strip, owner } of docs.splice(0)) {
      const lines: string[] = [];
      while (i < n) {
        const eol = input.indexOf('\n', i);
        const raw = input.slice(i, eol < 0 ? n : eol);
        i = eol < 0 ? n : eol + 1;
        // <<- drops leading tabs, from the body and the delimiter's line; << keeps them, so "\tEOF" doesn't end it
        const line = strip ? raw.replace(/^\t+/, '') : raw;
        if (line === h.delim) break;
        // in an unquoted heredoc a \ at the end of a line joins the next one, which then can't end the body
        if (!h.quoted && /(^|[^\\])(\\\\)*\\$/.test(raw)) unreadable("a line ending in \\ inside a heredoc whose delimiter isn't quoted: quote it (<<'EOF')");
        lines.push(line);
      }
      h.body = lines.join('\n');
      // an unquoted heredoc's $(…), `…` and ${…} run before the command reads the body
      if (!h.quoted) readers(h.body, sink(owner), opts).body();
    }
  };

  while (i < n) {
    const c = input[i];
    if (c === '\\') {
      if (input[i + 1] === '\n') { i += 2; continue; }
      if (i + 1 < n) { word += input[i + 1]; inWord = true; quoted = true; }
      i += 2;
      continue;
    }
    if (c === "'") {
      const close = input.indexOf("'", i + 1);
      if (close < 0) unreadable('unclosed quote');
      take(i, close + 1, input.slice(i + 1, close));
      quoted = true;
      continue;
    }
    if (c === '"') {
      const r = read.dq(i + 1);
      take(i, r.end, r.text, r.expands);
      quoted = true;
      continue;
    }
    if (c === '`') {
      const r = read.backtick(i + 1, false);
      take(i, r.end, r.text, true);
      continue;
    }
    if (c === '$') {
      if (input[i + 1] === "'") {
        const r = read.ansiC(i + 2);
        take(i, r.end, r.text);
        quoted = true;
        ansi = true;
        continue;
      }
      if (input[i + 1] === '"') unreadable('$"…", which bash reads as a quote and zsh as a $ and a quote: write "…"');
      const r = read.dollar(i, 'word');
      take(i, r.end, r.text, r.expands);
      continue;
    }
    // process substitution
    if ((c === '<' || c === '>') && input[i + 1] === '(') {
      const close = read.subst(i + 2, 'word');
      take(i, close + 1, addSubstitution(input.slice(i + 2, close)), true);
      continue;
    }
    if (c === '#' && !inWord) {
      while (i < n && input[i] !== '\n') i++;
      continue;
    }
    let state = inCase();
    // an operator ends the word before it, which can move the case on: case x⏎in, a|b), esac;
    if (state && state !== 'body' && inWord && /[\n;&|()<>]/.test(c)) {
      if (state === 'subject' && c !== '\n') unreadable('a case whose word is followed by an operator: write case <word> in');
      endWord();
      state = inCase();
    }
    if (state === 'subject' && /[\n;&|()<>]/.test(c)) unreadable('a case whose word is missing: write case <word> in');
    if (state === 'in' || state === 'pattern') {
      // between the word and in, and inside a pattern list, a newline is only a space; | separates patterns
      if (c === '\n' || c === '|') { endWord(); i++; if (c === '\n') readBodies(); continue; }
      if (c === '(') {
        // a pattern list may open with (; anywhere else zsh reads ( as a glob group
        if (state === 'pattern' && patternFresh && !inWord) { i++; patternFresh = false; continue; }
        unreadable('a ( inside a case pattern, which zsh reads as a glob group: write each pattern on its own, separated by |');
      }
      if (c === ')' && state === 'pattern') {
        endWord();
        if (patternFresh) unreadable('a case item without a pattern');
        endSegment();
        joined += ')';
        cases[cases.length - 1] = 'body';
        i++;
        continue;
      }
      if (/[;&<>)]/.test(c)) unreadable('a shell operator inside a case pattern: quote it');
    }
    // ;; ends an item's commands, as zsh's ;& and ;| and bash's ;;& do: the next pattern list follows
    if (c === ';' && state === 'body') {
      const end = /^;(;&?|&|\|)/.exec(input.slice(i, i + 3));
      if (end) {
        endSegment();
        joined += end[0];
        i += end[0].length;
        cases[cases.length - 1] = 'pattern';
        patternFresh = true;
        continue;
      }
    }
    if (c === '\n') {
      endSegment();
      // a newline after a pipe or a && or || continues the same list
      if (!/(\||&&)$/.test(joined)) joined += '\n';
      i++;
      readBodies();
      continue;
    }
    if (c === ' ' || c === '\t') { endWord(); i++; continue; }
    // zsh replaces a word starting with = by the path of the command it names (=bash), and =(…) is its process
    // substitution; == and [[ … =~ … ]] are comparisons
    if (c === '=' && !inWord && /[^\s=~;&|<>)]/.test(input[i + 1] ?? ' ')) unreadable("zsh's =command, which runs whatever the name finds on PATH: write the command's name or path");
    if (c === '=' && !quoted && /^[A-Za-z_][A-Za-z0-9_]*=$/.test(word) && /[^\s=;&|()<>]/.test(input[i + 1] ?? ' ')) unreadable("an assignment starting with =, which zsh replaces by a command's path");
    // bash reads NAME[…] as one word, operators and spaces included (a[1<<2]=x is no heredoc), and zsh refuses it
    if (c === '[' && inWord && !quoted && /^[A-Za-z_][A-Za-z0-9_]*$/.test(word)) {
      for (let j = i + 1; j < n && input[j] !== ']'; j++) {
        if (input[j] === '\\') { j++; continue; }
        if (input[j] === "'" || input[j] === '"') { const close = input.indexOf(input[j], j + 1); if (close < 0) break; j = close; continue; }
        if (/[\s#;&|<>()]/.test(input[j])) unreadable('a subscript with spaces or shell operators in it: write it plainly');
      }
    }
    if (c === '(') {
      // NAME=( … ) is an array: its words are read as a command of their own, as before
      if (inWord && !quoted && /^[A-Za-z_][A-Za-z0-9_]*\+?=$/.test(word)) { endSegment(); joined += '('; if (nested) depth++; i++; continue; }
      // () with nothing between is a function definition (f() { … }), or zsh's anonymous function () { … }
      let k = i + 1;
      while (input[k] === ' ' || input[k] === '\t') k++;
      if (input[k] === ')') unreadable(FUNCTION);
      if (inWord || input[i - 1] === ')') unreadable("a ( inside a word or right after a ): zsh reads it as a glob group or qualifier, and *(e:…:) or (x)(e:…:) runs code; bash refuses it");
      if (input[i + 1] === '(') {
        // (( … )) is arithmetic, unless its first ( closes on its own: then it is two subshells, as bash and zsh read it
        const a = read.arith(i + 2);
        if (a) {
          if (docs.length && input.slice(i, a.end).includes('\n')) unreadable('a heredoc whose line goes on inside (( )): start the heredoc after them');
          endWord();
          if (pending) unreadable('a redirect without a target');
          if (sealed) unreadable(`a command after ${sealed} on the same line, zsh's short if or while: write if …; then …; fi`);
          words.push(`((${a.text}))`);
          sealed = '(( … ))';
          i = a.end;
          continue;
        }
      }
      endSegment();
      joined += '(';
      if (nested) depth++;
      i++;
      continue;
    }
    if (c === ')') {
      if (nested && depth === 0) {
        endSegment();
        if (docs.length) unreadable('a heredoc inside $( ) whose body comes after the ): end the heredoc inside it');
        return i;
      }
      if (depth > 0) depth--;
    }
    if (c === ';' || c === ')') { endSegment(); joined += c; i++; if (input[i] === ';') { joined += ';'; i++; } continue; }
    if (c === '&') {
      if (input[i + 1] === '>') {
        endWord();
        let op = input[i + 2] === '>' ? '&>>' : '&>';
        if (input[i + op.length] === '|' || input[i + op.length] === '!') op += input[i + op.length];
        pending = { op };
        i += op.length;
        continue;
      }
      endSegment();
      const op = input[i + 1] === '&' ? '&&' : '&';
      joined += op;
      i += op.length;
      continue;
    }
    if (c === '|') {
      endSegment();
      const op = input[i + 1] === '|' || input[i + 1] === '&' ? c + input[i + 1] : c;
      joined += op;
      i += op.length;
      continue;
    }
    if (c === '>' || c === '<') {
      // a leading fd number belongs to the redirect, not to the words
      let fd: number | undefined;
      if (inWord && !quoted && /^\d+$/.test(word)) { fd = Number(word); word = ''; inWord = false; } else endWord();
      if (pending) unreadable('a redirect without a target');
      let op: string = c;
      let j = i + 1;
      if (c === '<') {
        if (input[j] === '<') { j++; if (input[j] === '<') { op = '<<<'; j++; } else if (input[j] === '-') { op = '<<-'; j++; } else op = '<<'; }
        else if (input[j] === '>' || input[j] === '&') { op += input[j]; j++; }
      } else {
        if (input[j] === '>') { op = '>>'; j++; }
        if (input[j] === '&') { op += '&'; j++; }
        // >| and zsh's >! write over a file noclobber would keep
        if (input[j] === '|' || input[j] === '!') { op += input[j]; j++; }
      }
      pending = { op, ...(fd !== undefined ? { fd } : {}) };
      i = j;
      continue;
    }
    word += c;
    inWord = true;
    // an unquoted pattern or brace list is expanded too: a file's name can be made into code (eval echo x*)
    if ('*?[{'.includes(c)) expands = true;
    i++;
  }
  if (nested) unreadable('unclosed substitution');
  endSegment();
  // the last line's heredocs, when the command ends right after it
  if (docs.length) readBodies();
  return n;
}

/** Where readers put the substitutions they find: add returns the mark that stands for one in a word. */
interface Sink { add: (body: string) => string; count: () => number; drop: (keep: number) => void }

/**
 * The readers of quoted and expanded text, over one string: the command line, or an unquoted heredoc's body.
 * Each returns the text it read, with substitutions replaced by their marks, and the index just past it.
 */
function readers(input: string, sink: Sink, opts: ParseOptions) {
  const n = input.length;
  /** expands: the shell expands something in the text read (a variable, a substitution, arithmetic). */
  type Read = { text: string; end: number; expands?: boolean };
  // a $ the shell may expand: anything but one before a space, a quote or the end (zsh's $=x, $~x and $^x included)
  const expandsAt = (j: number) => j + 1 < n && !/[\s"']/.test(input[j + 1]);
  // after "$(", "<(" or ">(": the index of the ) that closes it. where: what it sits in, a word, double quotes, a
  // heredoc's body, arithmetic or ${…}
  const subst = (from: number, where: Where): number => {
    const close = deeper(() => lex(input, from, true, { segments: [], substitutions: [], owners: [] }, opts));
    // bash 3.2 reads no heredocs in $( ): over several lines a ) or ' in a body can end it elsewhere, and what comes
    // after that end runs as commands
    if (input.slice(from, close).includes('\n')) {
      // in a string bash runs, that is refused outright: the parser doesn't follow bash 3.2 any further
      if (opts.bash) unreadable('a $( ) over several lines in a command string bash or sh runs, which bash 3.2 reads differently from zsh: put the commands in a script, or keep the $( ) on one line');
      // nor inside a heredoc's body, ${…} or arithmetic, where bash 3.2 ends it by other rules again
      if (where !== 'word' && where !== 'dq') unreadable('a $( ) over several lines inside a heredoc, ${…} or $((…)), which bash 3.2 ends elsewhere: keep it on one line');
      // at the top, where zsh runs the command, bash 3.2's reading is checked too. It is fine when bash 3.2 finds no
      // end (it refuses the command), or ends it early inside double quotes with plain text up to the real ), which
      // stays text to it
      const early = bash32Close(input, from, where === 'word');
      if (early >= 0 && early !== close && !(where === 'dq' && early < close && !/["`$\\]/.test(input.slice(early + 1, close)))) {
        unreadable("a $( ) over several lines that bash 3.2 ends at another ), since it reads no heredocs in it: put the heredoc outside the $( ), as in git commit -F - <<'EOF'");
      }
    }
    return close;
  };
  const backtick = (from: number, inDq: boolean): Read => {
    let body = '';
    for (let j = from; j < n; j++) {
      const ch = input[j];
      if (ch === '`') return { text: sink.add(body), end: j + 1 };
      // inside backticks \` \\ and \$ (and \" inside double quotes) stand for the character itself
      if (ch === '\\' && j + 1 < n && ('`\\$'.includes(input[j + 1]) || (inDq && input[j + 1] === '"'))) { body += input[j + 1]; j++; continue; }
      body += ch;
    }
    unreadable('unclosed backtick');
  };
  // after "${": to the closing }, with what is inside it read as bash and zsh both would
  const param = (from: number): Read => {
    if (input[from] === '(') unreadable("zsh's parameter flags ${(…)…}, and (e) runs the value as code");
    let text = '${';
    for (let j = from; j < n;) {
      const ch = input[j];
      if (ch === '}') {
        // bash's ${x@P} expands the value as a prompt, running any $(…) in it
        if (/@[A-Za-z]$/.test(text)) unreadable('a ${…@…} transformation, and @P runs the value as code');
        return { text: `${text}}`, end: j + 1 };
      }
      if (ch === '\\') { text += input.slice(j, j + 2); j += 2; continue; }
      // bash 3.2 ends ${ at the first }, zsh counts the { inside
      if (ch === '{') unreadable('a { inside ${…}, which bash and zsh read differently');
      // inside double quotes bash keeps a '…' together and zsh doesn't ("${x:-'}'}"): one with plain text in it reads
      // the same either way
      if (ch === "'") {
        const close = input.indexOf("'", j + 1);
        if (close < 0 || /[{}"$`\\\n]/.test(input.slice(j + 1, close))) unreadable("a ' inside ${…} around braces, quotes or $, which bash and zsh read differently");
        text += input.slice(j + 1, close);
        j = close + 1;
        continue;
      }
      if (ch === '"') { const r = dq(j + 1); text += r.text; j = r.end; continue; }
      if (ch === '$') { const r = dollar(j, 'param'); text += r.text; j = r.end; continue; }
      if (ch === '`') { const r = backtick(j + 1, false); text += r.text; j = r.end; continue; }
      text += ch;
      j++;
    }
    unreadable('unclosed ${');
  };
  // after "((" or "$((": to just past the )) that closes it; null when its first ( closes alone, which makes it a
  // subshell (( … ) … ) or a substitution $( ( … ) … ), as bash and zsh read it. << in it is a shift, not a heredoc
  const arith = (from: number): Read | null => {
    // when it turns out to be a subshell or a substitution after all, what was found inside is read again as that
    const kept = sink.count();
    let text = '';
    let d = 0;
    for (let j = from; j < n;) {
      const ch = input[j];
      if (ch === '(') { d++; text += ch; j++; continue; }
      if (ch === ')') {
        if (d > 0) { d--; text += ch; j++; continue; }
        if (input[j + 1] === ')') return { text, end: j + 2 };
        sink.drop(kept);
        return null;
      }
      if (ch === "'" || ch === '"' || ch === '\\') unreadable('quotes or a backslash inside (( )), which bash and zsh read differently');
      if (ch === '$') { const r = dollar(j, 'arith'); text += r.text; j = r.end; continue; }
      if (ch === '`') { const r = backtick(j + 1, false); text += r.text; j = r.end; continue; }
      text += ch;
      j++;
    }
    unreadable('unclosed arithmetic');
  };
  const dollar = (j: number, where: Where): Read => {
    const next = input[j + 1];
    if (next === '(') {
      if (input[j + 2] === '(') {
        const a = deeper(() => arith(j + 3));
        if (a) return { text: `$((${a.text}))`, end: a.end, expands: true };
      }
      const close = subst(j + 2, where);
      return { text: sink.add(input.slice(j + 2, close)), end: close + 1, expands: true };
    }
    if (next === '{') return { ...deeper(() => param(j + 2)), expands: true };
    if (next === '[') unreadable('$[…], an old form of arithmetic: write $((…))');
    if (next === '"' && where === 'param') unreadable('$"…" inside ${…}');
    return { text: '$', end: j + 1, expands: expandsAt(j) };
  };
  /** After an opening ": to just past the closing one. */
  const dq = (from: number): Read => {
    let text = '';
    let expands = false;
    for (let j = from; j < n;) {
      const ch = input[j];
      if (ch === '"') return { text, end: j + 1, expands };
      if (ch === '\\') {
        const e = input[j + 1];
        if (e === '\n') { j += 2; continue; }
        if (e !== undefined && '$`\\"'.includes(e)) { text += e; j += 2; continue; }
        text += ch;
        j++;
        continue;
      }
      if (ch === '$') { const r = dollar(j, 'dq'); text += r.text; j = r.end; if (r.expands) expands = true; continue; }
      if (ch === '`') { const r = backtick(j + 1, true); text += r.text; j = r.end; expands = true; continue; }
      text += ch;
      j++;
    }
    unreadable('unclosed quote');
  };
  /** The whole string as an unquoted heredoc's body: like double quotes, but a " is just a character. */
  const body = (): void => {
    for (let j = 0; j < n;) {
      const ch = input[j];
      if (ch === '\\') { j += 2; continue; }
      if (ch === '$') { j = dollar(j, 'heredoc').end; continue; }
      if (ch === '`') { j = backtick(j + 1, false).end; continue; }
      j++;
    }
  };
  /** After "$'": the quote read with its escapes. */
  const ansiC = (from: number): Read => {
    let text = '';
    for (let j = from; j < n;) {
      const ch = input[j];
      if (ch === "'") return { text, end: j + 1 };
      if (ch !== '\\') { text += ch; j++; continue; }
      const e = input[j + 1] ?? '';
      if (Object.hasOwn(ANSI_ESCAPES, e)) { text += ANSI_ESCAPES[e]; j += 2; continue; }
      const oct = /^[0-7]{1,3}/.exec(input.slice(j + 1, j + 4));
      const hex = e === 'x' ? /^[0-9A-Fa-f]{1,2}/.exec(input.slice(j + 2, j + 4)) : null;
      let code: number;
      if (oct) { code = parseInt(oct[0], 8); j += 1 + oct[0].length; }
      else if (hex) { code = parseInt(hex[0], 16); j += 2 + hex[0].length; }
      else unreadable(`the escape \\${e} in $'…', which bash and zsh read differently`);
      if (code === 0 || code > 0xff) unreadable(`an escape in $'…' for a character the rules can't follow`);
      text += String.fromCharCode(code);
    }
    unreadable("unclosed $'…' quote");
  };
  return { subst, backtick, param, arith, dollar, dq, body, ansiC };
}

/**
 * Where bash 3.2 ends a $( … ) whose inside starts at from: the index of its ), or -1 when it finds none. It follows
 * bash 3.2's parse_matched_pair, which reads the inside as text: it counts ( and ), skips quotes (and, inside double
 * quotes, `…`, $(…), ${…} and $[…]), and skips comments when the $( ) is no part of double quotes (comments). It knows
 * nothing of heredocs, nor of ${…} and $[…] outside double quotes.
 */
function bash32Close(input: string, from: number, comments: boolean): number {
  const n = input.length;
  const FIRSTCLOSE = 1, ALLOWESC = 2, DQUOTE = 4, COMMAND = 8;
  // from i, just past the close of a pair whose open was just read, or -1 at the end of the input; qc is the quote the
  // pair is, '' for $( ), ${ }, $[ ] and `…` inside double quotes
  const pair = (i: number, qc: string, open: string, close: string, flags: number): number => {
    const checkComment = (flags & COMMAND) !== 0 && qc !== "'" && qc !== '"' && (flags & DQUOTE) === 0;
    const rflags = qc === '"' ? DQUOTE : flags & DQUOTE;
    let count = 1, pass = false, dollar = false, comment = false, last = '';
    while (count) {
      // the shell drops a \ and a newline as it reads them, except inside '…' or right after a \
      if (qc !== "'" && !pass && input[i] === '\\' && input[i + 1] === '\n') { i += 2; continue; }
      if (i >= n) return -1;
      const ch = input[i++];
      if (comment) { last = ch; if (ch === '\n') comment = false; continue; }
      if (checkComment && ch === '#' && (last === '' || last === '\n' || last === ' ' || last === '\t')) comment = true;
      if (pass) { pass = false; last = ch; continue; }
      if (ch === close) count--;
      else if (open !== close && dollar && open === '{' && ch === open) count++;
      else if (!(flags & FIRSTCLOSE) && ch === open) count++;
      last = ch;
      // '…' has no escapes, $'…' does
      if (open === "'") { if ((flags & ALLOWESC) && ch === '\\') pass = true; continue; }
      if (ch === '\\') pass = true;
      let end = 0;
      if (open !== close) {
        if (ch === "'" || ch === '"' || ch === '`') end = pair(i, ch, ch, ch, dollar && ch === "'" ? ALLOWESC | rflags : rflags);
      } else if (open === '"' && ch === '`') end = pair(i, '', '`', '`', rflags);
      else if (dollar && (ch === '(' || ch === '{' || ch === '[')) {
        if (open === ch) count--;
        end = ch === '(' ? pair(i, '', '(', ')', rflags & ~DQUOTE) : ch === '{' ? pair(i, '', '{', '}', FIRSTCLOSE | rflags) : pair(i, '', '[', ']', rflags);
      }
      if (end < 0) return -1;
      if (end > 0) { i = end; last = input[end - 1]; }
      dollar = ch === '$';
    }
    return i;
  };
  const end = pair(from, '', '(', ')', comments ? COMMAND : 0);
  return end < 0 ? -1 : end - 1;
}

/**
 * Whether a word holds NAME[…] with a $( ), a ` or a substitution's output in the subscript. zsh reads the subscript as
 * code again where the word names a variable (printf -v, read, let, declare, export), and bash 3.2 does too (read,
 * let, declare, [[ … -eq … ]]), so the command in it would run unjudged. Plain arithmetic, $((i + 1)), is fine.
 */
function subscriptCode(word: string): boolean {
  for (let open = word.indexOf('['); open >= 0; open = word.indexOf('[', open + 1)) {
    // a name's end right before it: digits back to a letter or _
    let k = open - 1;
    while (k >= 0 && word[k] >= '0' && word[k] <= '9') k--;
    if (k < 0 || !/[A-Za-z_]/.test(word[k])) continue;
    let j = open + 1;
    for (let depth = 1; j < word.length && depth; j++) { if (word[j] === '[') depth++; else if (word[j] === ']') depth--; }
    if (/[`\u0000]|\$\(/.test(word.slice(open + 1, j).replace(PLAIN_ARITH, ''))) return true;
    // what it holds covers any subscript inside it, so a long word is walked once
    open = j - 1;
  }
  return false;
}
// $(( … )) over numbers, names, operators and one level of parentheses: no command in it, in bash or zsh
const PLAIN_ARITH = /\$\(\((?:[\w\s+\-*/%<>=!&|^~?:,.]|\([\w\s+\-*/%<>=!&|^~?:,.]*\))*\)\)/g;

type Where = 'word' | 'dq' | 'heredoc' | 'arith' | 'param';

export function hasSubstitution(word: string): boolean {
  return word.includes(SUBST_MARK);
}

/** When a word is exactly one substitution, its index in `substitutions`. */
export function wholeSubstitution(word: string): number | null {
  const m = /^\u0000SUBST(\d+)\u0000$/.exec(word);
  return m ? Number(m[1]) : null;
}

/** A redirect that copies or closes a file descriptor (2>&1, <&3, >&-), with no file of its own. */
export function isDuplication(r: Redirect): boolean {
  return (r.op === '<&' || r.op === '>&') && /^(\d+-?|-)$/.test(r.target);
}
