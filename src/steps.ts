// What an agent is doing, step by step, in plain words: a label for each tool call, built from the call's input only
// (never a tool's output or a file's contents), and a short line from each thinking summary. Every free-text part is
// cut short, and secret-looking values are blanked before anything is shown.
import { isAbsolute, resolve } from 'node:path';
import { parseAddress } from './mailbox.ts';

/** One thing Nova did while it worked: a tool call ('step') or a line of its thinking ('thought'). */
export interface Step { at: number; kind: 'step' | 'thought'; label: string }

/** Where paths are shown from: a project's checkout, then the home folder. `cwd` resolves relative paths. */
export interface Places { projects?: { name: string; path: string }[]; home?: string; cwd?: string }

/** What a blanked value shows as. */
export const HIDDEN = '•••';
/** The longest a step's label and a thought's line get. */
export const STEP_MAX = 80;
export const THOUGHT_MAX = 120;
/** The most steps one run keeps: in its agent's live state, and on Nova's reply. */
export const MAX_STEPS = 300;
/** How much of one free-text value is read at all. */
const READ_MAX = 4_000;

// ---------- redaction ----------
//
// Labels are made on the server's only thread while Nova works, so every rule here takes time in step with the text's
// length: a run of characters is read once, from its start, and no rule has repeats that can backtrack over the same
// text again and again.

/** Values that look like a key or a token wherever they appear. */
const TOKENS: RegExp[] = [
  /-----BEGIN[A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END[A-Z ]*PRIVATE KEY-----|$)/g,
  /\bsk-[A-Za-z0-9_-]{8,}/g, // Anthropic, OpenAI
  /\b[rsp]k_(?:live|test)_[A-Za-z0-9]{8,}/g, // Stripe
  /\bgh[pousr]_[A-Za-z0-9]{8,}/g, /\bgithub_pat_[A-Za-z0-9_]{8,}/g,
  /\bxox[a-z]-[A-Za-z0-9-]{6,}/gi, /\bxapp-[A-Za-z0-9-]{6,}/g, // Slack
  /\b(?:AKIA|ASIA)[0-9A-Z]{12,}/g, // AWS access key ids
  /\bAIza[0-9A-Za-z_-]{20,}/g, // Google
  /\bglpat-[A-Za-z0-9_-]{10,}/g, /\bnpm_[A-Za-z0-9]{20,}/g, /\bnvp_[A-Za-z0-9_-]{10,}/g,
  /\b[0-9a-f]{32,}\b/gi, // long hex
];
/** A JWT: its first part is read whole, then blanked when a second part follows it. */
const JWT = /\beyJ[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]*)?)?/g;
/**
 * A URL scheme read whole from its first letter, then the URL's user and password, or its query string and fragment.
 * A run of letters that isn't a scheme matches too, and is put back as it was: that way it is never read again.
 */
const URL_USER = /\b([a-z][a-z0-9+.-]*)(:\/\/[^\s/@?#]*@)?/gi;
const URL_QUERY = /\b([a-z][a-z0-9+.-]*)(?::\/\/([^\s?#]*)([?#][^\s"'<>`]*)?)?/gi;

/**
 * A name right before "=", ":=" or ":", a quote that closes it (escaped, as in JSON inside a string, or curly), a "]"
 * when it is an index ('process.env["DB_PASSWORD"] = …', "user[password]=…"), and the sign; "*" around the sign is
 * markdown. The name is read from its first character only, so it is read once. "=>" is an arrow, not a sign: "token =>
 * token.id" names nothing, and "password => X" is NEAR's.
 */
const NAMED = /(?<![\w.-])([\w.-]+)(\\*["'`”’]?)\]?\**\s*(:=|=(?!>)|:)\**\s*/g;
/**
 * A type between a name's ":" and its value: "password: string = …", "PASSWORD: str = …", "pwd: &str = …". Its parts
 * can't overlap, so a miss gives up after one pass over the type's word.
 */
const TYPED = /[&*]?[A-Za-z_$][\w$.]*(?:<[^<>=\n]{0,40}>)?(?:\[\])?\??\s*=(?![=>])\s*/y;
/** Words that make a name a secret's: "DB_PASSWORD", "apiKey", "session_token". */
const SECRET_WORD = /key|token|secret|passw(?:or)?d|pass.?phrase|passcode|pwd|auth|credential|cookie|session|private|signature/i;
/** Of those, the words whose value is blanked after a ":" even with no digit in it: "password: correcthorsebattery". */
const STRONG_WORD = /passw(?:or)?d|pass.?phrase|passcode|pwd|secret|token|credential|api.?key/i;
/**
 * "pass" and "pw" as words of their own in a name, which are a password too: "db_pass", "DB_PASS", "smtpPass", "pw",
 * "new_pw", "dbPw", never "compass", "passed" or "pwa".
 */
const PASS_WORD = /(?<![A-Za-z])(?:pass|pw)(?![a-z])|(?<![A-Za-z])(?:PASS|PW)(?![A-Z])|(?<![A-Z])(?:Pass|Pw)(?![a-z])/;
/** A name that ends in a PIN: "pin", "user_pin", "userPin", "PIN_CODE", never "spin", "pinned" or "pin_version". */
const PIN_NAME = /(?:(?<![A-Za-z])(?:pin|Pin|PIN)|(?<=[a-z])(?:Pin|PIN))(?:[-_]?(?:code|Code|CODE|number|Number|NUMBER))?$/;
/** A password's name in other languages, as a word of a name: "db_passwort", "dbKennwort", "SENHA", "mot_de_passe". */
const OTHER_NAME = new Set(['passwort', 'kennwort', 'wachtwoord', 'contrasena', 'senha', 'losenord', 'passord', 'adgangskode', 'salasana', 'haslo', 'heslo', 'sifre', 'motdepasse']);
function otherName(name: string) {
  const words = name.replace(/([a-z\d])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z]+/);
  return words.some(w => OTHER_NAME.has(w)) || /mot[-_.]?de[-_.]?passe/i.test(name);
}
const secretName = (name: string) => SECRET_WORD.test(name) || PASS_WORD.test(name) || otherName(name) || PIN_NAME.test(name);
const strongName = (name: string) => STRONG_WORD.test(name) || PASS_WORD.test(name) || otherName(name);
/** A name written as an environment variable: "DATABASE_URL". */
const ENV_NAME = /^[A-Z][A-Z0-9_]+$/;
/** Words after a ":" that say what kind of value a field takes, not what it holds: "password: string". */
const TYPE_WORD = /^(?:string|number|boolean|bool|int|str|null|nil|none|undefined|true|false|any|unknown|object|optional|required)$/i;
/** English words for a secret said in words: "the password is …", "the API token was …", "PIN: …". */
const SAID_EN = String.raw`(?:api|access|secret|private)[ _-]?key|pass(?:word|wd|code|[ _-]?phrase)?|pwd|pw|secret|token|key|credentials?|pin(?:[ _-]?(?:code|number))?`;
/** A password in other languages, as a word of its own: German, French, Spanish, Portuguese, Dutch, Nordic, Polish, Czech, Turkish, Vietnamese, Indonesian, Russian. */
const SAID_OTHER = String.raw`passw(?:ort|örter)|kennw(?:ort|örter)|mots?[\s_-]de[\s_-]passe|contrase(?:ñ|ñ?)a|senha|palavras?[\s_-]passe|wachtwoord(?:en)?|lösenord|passord|adgangskode|salasana|hasło|heslo|şifre|mật[\s_]khẩu|kata[\s_]sandi|парол[ьяи]`;
/** ...and in scripts where it can follow a prefix or another word with no space: Arabic, Hebrew, Chinese, Japanese, Korean, Hindi. */
const SAID_SCRIPT = String.raw`كلمة[\s_](?:ال)?(?:مرور|سر)|סיסמ[הא]|密[码碼钥鑰]|口令|パスワード|暗証番号|비밀번호|패스워드|पासवर्ड`;
/** "is" in those languages, and a dash that stands for it ("Пароль — …"); then words that can come before the value. */
const SAID_VERB = String.raw`is|was|are|were|ist|war|sind|lautet|est|était|es|era|é|è|är|er|je|это|был[аио]?|هي|هو|היא|הוא|là|adalah|—|–`;
const SAID_FILLER = String.raw`still|now|currently|just|actually|probably|literally|set to|jetzt|noch|nun|maintenant|toujours|ahora|todavía|agora|ainda|nu|nog|сейчас|теперь`;
/** "is" written straight after the word, with no space: "密码是…", "パスワードは…", "비밀번호는 …". */
const SAID_PARTICLE = '是|为|為|は|が|も|는|은|가|이';
/**
 * A secret named in words, then "is", "was" or a sign: "the password is …", "the API token was …", "pass phrase: …",
 * "Das Passwort ist …", "密码是…". One filler word may come before the value ("the password is still …"), and "*"
 * around the words is markdown.
 */
const SAID = new RegExp(
  String.raw`(?:(?<![\p{L}\p{M}])(${SAID_EN})|(?<![\p{L}\p{M}])(${SAID_OTHER})|(${SAID_SCRIPT}))s?\**` +
    String.raw`(?:\s+(${SAID_VERB})(?![\p{L}\p{M}\p{N}_'’])(?:\s*:|\s+(?:${SAID_FILLER})(?![\p{L}\p{M}\p{N}_'’]))?|\s*(${SAID_PARTICLE})|\s*(=(?!>)|:))\**\s*`,
  'giu',
);
/** English words a secret can follow with no sign: "Password X works", "the secret X", "apikey X", "x-api-key X", "pw X". */
const NEAR_EN = String.raw`pass(?:word|wd|code|[ _-]?phrase)|pwd|pw|secret|token|auth[ _-]?token|(?:api|access|secret|private)[ _-]?key|key`;
/** Arrows that stand for "is": "password -> X", "password ⇒ X". */
const ARROW = String.raw`-{1,2}>|=>|~>|[→⇒⟶⟹⇨➔➜➝➞⇾↦⟼]`;
/** What comes between a secret's name and its value when no sign does: a closing quote or markdown, then a space, an arrow, or "to" or "as". */
const NEAR_GAP = String.raw`(?![\p{L}\p{M}\p{N}])[*_"'\x60”’»›」』]*(?:\s*(?:${ARROW})\s*|\s+(?:to|as)\s+|\s+)`;
/**
 * A secret's name, in English or another language, then a value with no sign before it: after a space, an arrow, or
 * "to" or "as" ("Set ‘password’ to ‘X’"). The value is blanked only when it looks like a secret (near). Chinese,
 * Japanese and Korean words can follow another word with no space ("数据库密码 X").
 */
const NEAR = new RegExp(String.raw`(?:(?<![\p{L}\p{M}\p{N}])(?:${NEAR_EN}|${SAID_OTHER})|${SAID_SCRIPT})${NEAR_GAP}`, 'giu');
/** The same, for a name that ends in one of those words in camelCase: "npmAuthToken X", "dbPassword X", "clientSecret X". */
const NEAR_CAMEL = new RegExp(String.raw`(?<=[a-z\d])(?:Pass(?:word|wd|phrase|code)|Pwd|Secret|Token|(?:Api|Auth|Access|Secret|Private)Key)${NEAR_GAP}`, 'gu');
/** A character in a word that isn't part of a plain word: a digit, or a sign other than ' _ . / -. */
const NOT_PLAIN = /[^\p{L}\p{M}'’_./-]/u;
/** Quotes, brackets and markdown around a word, and the punctuation that ends a sentence after it. */
const OPENERS = '("\'`“‘„«‹「『*<[{', CLOSERS = '.,;:!?…)]}>"\'`”’»›」』*';
/** A word that looks like a secret, not a word: a digit or a sign in it, or small letters and capitals mixed in 8 characters or more. */
const looksSecret = (w: string) => !!w && (NOT_PLAIN.test(w) || (w.length >= 8 && /\p{Ll}/u.test(w) && /\p{Lu}/u.test(w.slice(1))));
/** An Authorization header's name and sign, right before its scheme: "Authorization: ", '"authorization": "'. */
const HEADER = /authorization\W{0,4}[:=]\W{0,4}$/i;

/** Mail fields that come before an address with a ":": "from:sam@example.com" names no password. */
const MAIL_FIELD = /^(?:from|to|cc|bcc|mailto|reply-to|sender)$/i;

/** How unpredictable a run of characters is, in bits per character. */
function entropy(s: string) {
  const n = new Map<string, number>();
  for (const ch of s) n.set(ch, (n.get(ch) ?? 0) + 1);
  let e = 0;
  for (const c of n.values()) { const p = c / s.length; e -= p * Math.log2(p); }
  return e;
}
/**
 * A long run of base64-ish characters that reads like noise, not words: digits and letters mixed, with far more capitals
 * or digits than a camelCase name has, and no character repeated much.
 */
function randomish(s: string) {
  if (s.length < 20 || !/[a-z]/i.test(s)) return false;
  const e = entropy(s);
  if (e < 3.5) return false;
  const letters = s.replace(/[^a-z]/gi, '').length, upper = s.replace(/[^A-Z]/g, '').length, digits = s.replace(/\D/g, '').length;
  // a name made of words ("SDKActiveGoalMessage") is not a key
  const wordy = (s.match(/[A-Z]?[a-z]{2,}|[A-Z]{2,}(?![a-z])/g) ?? []).filter(w => w.length >= 3 && /[aeiouy]/i.test(w)).reduce((n, w) => n + w.length, 0);
  if (digits / s.length < 0.2 && wordy / letters >= 0.85) return false;
  if (upper && upper < letters) {
    const caps = upper / letters, runs = s.match(/[a-z]+/g) ?? [], run = runs.reduce((n, r) => n + r.length, 0) / (runs.length || 1);
    return caps >= 0.3 || digits / s.length >= 0.2 || (run < 2.6 && (digits > 0 || caps >= 0.2)) || (e >= 4.4 && s.length >= 28);
  }
  // one case only: random when digits are a big share, like a lowercase key
  return s.length >= 24 && digits / s.length >= 0.25;
}

/** The quote marks a value can be in, straight, curly, German, French or Japanese, and the mark that closes each. */
const CLOSER: Record<string, string> = { '"': '"', "'": "'", '`': '`', '“': '”', '‘': '’', '”': '”', '’': '’', '„': '“', '«': '»', '‹': '›', '「': '」', '『': '』' };

/**
 * Where the values in `s` end. It is asked about positions that only move forward through `s`, so each part of `s` is
 * searched once however many values are looked at.
 */
function values(s: string) {
  const next = (re: RegExp) => {
    let at = -1;
    return (from: number) => {
      if (at < from) { re.lastIndex = from; at = re.exec(s)?.index ?? s.length; }
      return at;
    };
  };
  // a quote right before a letter or a digit closes nothing: it is part of the value
  const space = next(/\s|["'`”’](?!\w)/g), stop = next(/[\s"'`”’,;&)]/g), pair = next(/[&;,](?=[\w.[\]-]+=)/g), digit = next(/\d/g);
  // Chinese, Japanese and Korean words and their punctuation: a word said there runs on with no space after it
  const wide = next(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}　-〿]/gu);
  /** Where a value's opening quote is, after any backslashes that escape it ('\"' in JSON inside a string), or -1. */
  const opening = (i: number) => {
    let k = i;
    while (s[k] === '\\') k++;
    return s[k] in CLOSER && (k === i || s[k] === '"' || s[k] === "'") ? k : -1;
  };
  const quoted = (i: number) => opening(i) >= 0;
  /**
   * A quoted value runs to its closing quote, or to the end when it has none. A quote after a backslash is inside the
   * value ("hun\"ter2"); one that was itself escaped open closes at the same escape ('\"hunter2\"').
   */
  const close = (i: number) => {
    const k = opening(i), q = CLOSER[s[k]];
    if (k > i) { const end = s.slice(i, k) + q, j = s.indexOf(end, k + 1); return j < 0 ? s.length : j + end.length; }
    for (let j = s.indexOf(q, k + 1); j >= 0; j = s.indexOf(q, j + 1)) {
      let b = 0;
      while (s[j - 1 - b] === '\\') b++;
      if (b % 2 === 0) return j + 1;
    }
    return s.length;
  };
  /** Where a value starts after a type ("password: string = …"), or -1 when there is none. */
  const typed = (i: number) => { TYPED.lastIndex = i; return TYPED.exec(s) ? TYPED.lastIndex : -1; };
  /** A secret's value: quoted, or up to a space or a closing quote. A "&", ";" or "," inside it ends it only before another name=value. */
  const long = (i: number) => (quoted(i) ? close(i) : Math.min(space(i), pair(i)));
  return {
    long,
    typed,
    /** An env file's value: quoted, or up to a space, a quote or one of , ; & ). */
    short: (i: number) => (quoted(i) ? close(i) : stop(i)),
    /**
     * A value after a ":" is a secret when it is quoted, or has a digit (six characters or more after a word like
     * "session"), or after a word like "password" is six characters or more and isn't a type like "string".
     */
    colon(i: number, strong: boolean) {
      if (quoted(i)) return close(i);
      const e = long(i), n = e - i;
      if (digit(i) < e) return n >= (strong ? 1 : 6) ? e : i;
      return strong && n >= 6 && !(n <= 16 && TYPE_WORD.test(s.slice(i, e).replace(/[.,;)\]}]+$/, ''))) ? e : i;
    },
    /** A PIN after a ":": quoted, or with a digit in it ("PIN: 4821"). A word stays: "pin: stable". */
    pin(i: number) {
      if (quoted(i)) return close(i);
      const e = long(i);
      return digit(i) < e ? e : i;
    },
    /**
     * The word after "the password is": quoted, or one with a digit, a symbol or a capital inside it ("hunter2",
     * "p@ss", "hunTer"). A plain word stays: "the key is to…". Punctuation that ends the sentence isn't part of it, and
     * neither is a Chinese, Japanese or Korean word right after it: "密码是Kx7m，用于…" says "Kx7m".
     */
    said(i: number) {
      if (quoted(i)) return close(i);
      let e = Math.min(space(i), wide(i));
      while (e > i && /[.,;:!?…)\]}]/.test(s[e - 1])) e--;
      const w = s.slice(i, e);
      return w && (/[^\p{L}\p{M}'’-]/u.test(w) || (/\p{Ll}/u.test(w) && /\p{Lu}/u.test(w.slice(1)))) ? e : i;
    },
    /**
     * The word right after a secret's name with no sign ("Password X works", "the secret `X`"), without the quotes or
     * brackets around it and the punctuation after it. It is blanked when it looks like a secret: a digit or a sign in
     * it, or small letters and capitals mixed in 8 characters or more. A plain word stays: "the password field", "the
     * secret sauce", "token bucket". A sign is no value: "password = X" and "dbPassword := X" are the other rules'.
     */
    near(i: number) {
      if (s[i] === '=' || s[i] === ':') return i;
      const e = Math.min(space(i), wide(i));
      let a = i, b = e;
      while (a < b && OPENERS.includes(s[a])) a++;
      while (b > a && CLOSERS.includes(s[b - 1])) b--;
      return looksSecret(s.slice(a, b)) ? e : i;
    },
  };
}
type Values = ReturnType<typeof values>;

/**
 * Blanks the value after each match of `re` in `s`: `end` says where it ends, or gives back its start to keep it. A kept
 * value is read on, so a name inside it ("x=password=…") is still found.
 */
function blankValues(s: string, re: RegExp, end: (m: RegExpExecArray, at: number, v: Values) => number): string {
  const v = values(s);
  let out = '', last = 0;
  re.lastIndex = 0;
  for (let m; (m = re.exec(s)); ) {
    const at = re.lastIndex, e = end(m, at, v);
    if (e > at) { out += s.slice(last, at) + HIDDEN; last = re.lastIndex = e; }
  }
  return out + s.slice(last);
}

/**
 * A name's value: every value of a secret's name ("DB_PASSWORD=…", "apiKey: …", "dbPassword := …") and of an env
 * file's ("DATABASE_URL=…"). After a type ("password: string = …") the type is blanked along with the value.
 */
function named([, name, quote, sign]: RegExpExecArray, at: number, v: Values): number {
  if (secretName(name)) {
    if (sign !== ':') return v.long(at);
    const t = v.typed(at);
    if (t >= 0) return Math.max(v.long(t), t);
    const strong = strongName(name);
    return !strong && PIN_NAME.test(name) ? v.pin(at) : v.colon(at, strong);
  }
  // an env name is the run's last part: "process.env.API_URL"
  const last = name.slice(Math.max(name.lastIndexOf('.'), name.lastIndexOf('-')) + 1);
  return sign !== ':' && !quote && ENV_NAME.test(last) ? v.short(at) : at;
}

/** A secret said in words: "the password is hunter2", "API key: …", "Das Passwort ist …", "密码是…". */
function said([, en, , , verb, particle, sign]: RegExpExecArray, at: number, v: Values): number {
  if (verb || particle) return v.said(at);
  if (sign === '=') return v.long(at);
  // a PIN is blanked when it has a digit; a password's name in another language is as strong as "password"; of the
  // English ones, "key" alone is weak
  return en && /^pin/i.test(en) ? v.pin(at) : v.colon(at, !en || strongName(en));
}

/** A secret right after its name with no sign: "Password X works", "the secret `X`", "password -> X". */
const near = (_m: RegExpExecArray, at: number, v: Values) => v.near(at);

/** A password before an "@" with no scheme in front: "admin:hunter2@db.internal". A URL's was blanked already. */
function userinfo(s: string): string {
  if (!s.includes('@')) return s;
  return s.replace(/\S+/g, w => {
    const c = w.indexOf(':'), at = w.lastIndexOf('@');
    if (c < 1 || at < c + 2 || w.includes('://') || !/[\w[]/.test(w[at + 1] ?? '')) return w;
    let u = c;
    while (u > 0 && /[\w.%+-]/.test(w[u - 1])) u--;
    return u < c && !MAIL_FIELD.test(w.slice(u, c)) ? `${w.slice(0, c + 1)}${HIDDEN}${w.slice(at)}` : w;
  });
}

// ---------- a password on a command line ----------

/** How a program takes a password on its command line. */
interface Cli {
  /** Flags whose value is a password: sshpass's "-p PASS". With `attached`, also written "-pPASS". */
  flags?: string[];
  attached?: boolean;
  /** Flags whose value is a user, then `sep`, then a password: curl's "-u admin:PASS". */
  user?: string[];
  sep?: string;
  /** Its flags count only after this word: "docker login -p PASS", never docker run's "-p 8080:80". */
  after?: string;
  /** Its first word that isn't a flag is "user/password@db": "sqlplus scott/tiger@orcl". */
  connect?: boolean;
  /**
   * Its "secrets set" (or "secret set", "secrets add") sets secrets: every value given there is one, "NAME VALUE",
   * "NAME=VALUE", or after -b or --body ("fly secrets set DB_PASSWORD X", "gh secret set NAME --body X").
   */
  secrets?: boolean;
}
const programs = (names: string, how: Cli) => names.split(' ').map(n => [n, how] as const);
/** Programs whose short flags carry a password: database and FTP clients, archivers, logins. */
const CLIS = new Map<string, Cli>([
  ...programs('mysql mysqldump mysqladmin mysqlimport mysqlcheck mysqlshow mysqlslap mysqlpump mysqlbinlog mysqlsh mariadb mariadb-dump mariadb-admin mariadb-import mariadb-check mycli', { flags: ['-p'], attached: true }),
  ...programs('sshpass 7z 7za 7zr 7zz', { flags: ['-p'], attached: true }),
  ...programs('sqlcmd bcp osql', { flags: ['-P'], attached: true }),
  ...programs('mongo mongosh mongodump mongorestore mongoexport mongoimport mongostat mongotop mongofiles cqlsh rabbitmqadmin ncftp ncftpget ncftpput ncftpls twine', { flags: ['-p'] }),
  ...programs('redis-cli keydb-cli valkey-cli', { flags: ['-a'] }),
  ...programs('ldapsearch ldapmodify ldapadd ldapdelete ldapwhoami ldapcompare ldapmodrdn ldapexop', { flags: ['-w'] }),
  ...programs('ldappasswd', { flags: ['-w', '-a', '-s'] }),
  ...programs('zip unzip zipcloak mosquitto_pub mosquitto_sub mosquitto_rr', { flags: ['-P'] }),
  ...programs('ssh-keygen', { flags: ['-N', '-P'] }),
  ...programs('openssl', { flags: ['-k'] }),
  ...programs('docker podman buildah skopeo nerdctl helm oras az cf oc', { flags: ['-p'], after: 'login' }),
  // publishing a package: "poetry publish -u me -p X", never "uv run -p 3.12"
  ...programs('poetry vsce ovsx', { flags: ['-p'], after: 'publish' }),
  ...programs('uv', { flags: ['-p', '-t'], after: 'publish' }),
  ...programs('pdm', { flags: ['-P'], after: 'publish' }),
  ...programs('hatch', { flags: ['-a'], after: 'publish' }),
  ...programs('dotnet', { flags: ['-k'], after: 'push' }),
  ...programs('fly flyctl doppler gh supabase infisical vercel', { secrets: true }),
  ...programs('curl', { user: ['-u', '--user', '-U', '--proxy-user'], sep: ':' }),
  ...programs('http https xh xhs', { user: ['-a'], sep: ':' }),
  ...programs('lftp', { user: ['-u', '--user'], sep: ',' }),
  ...programs('smbclient', { user: ['-U', '--user'], sep: '%' }),
  ...programs('sqlplus rman sqlldr expdp impdp', { connect: true }),
]);
/**
 * An option whose value is a secret on any program: "--password X", "--db-password=X", "-storepass X", "-passin X",
 * "--api-key X", "--secret-access-key X", "--token X", "--pat X", "--otp N", "--_auth X",
 * "--//registry.npmjs.org/:_authToken X", and kubectl's "--from-literal=NAME=X". Never "--password-file",
 * "--password-stdin", "--bypass" or "--path".
 */
const SECRET_OPTION = /(?:^|[-_.:/]|store|key)(?:pass(?:word|wd|phrase|code|in|out)?|pwd|secret|token|auth(?:[-_]?token)?|otp|pat|api[-_]?key|secret[-_]?(?:access[-_]?)?key)$|^from-literal$/;
const SECRET_OPTION_CAMEL = /[a-z](?:Pass(?:word|wd|phrase|code)?|Pwd|Secret|Token|ApiKey)$/;
const secretOption = (flag: string) => { const name = flag.replace(/^--?/, ''); return SECRET_OPTION.test(name.toLowerCase()) || SECRET_OPTION_CAMEL.test(name); };
/**
 * `w` without the characters at its end that `chars` holds. Read back from the end, so a long run is read once: a regex
 * like /[.,]+$/ tries again from each character of a run that doesn't reach the end.
 */
function trimEnd(w: string, chars: string) {
  let e = w.length;
  while (e > 0 && chars.includes(w[e - 1])) e--;
  return w.slice(0, e);
}
/** Words that follow a flag in prose, not a password: "use mysql -p to be asked for it", "the --password flag". */
const NOT_A_VALUE = new Set('a an the to and or is are was were be as at by for from in into of on with without instead flag flags option options argument arguments arg args switch parameter parameters param value values then so but if it its this that which when where here there not only also first after before prompt prompts again too'.split(' '));

/**
 * Blanks the passwords a command line carries, in a command an agent quotes, searches for or fails on: "--password X"
 * and "-storepass X" for any program, "-pPASS" and "-p PASS" for mysql, "-p PASS" for sshpass, "-u user:PASS" for curl.
 * A command is read a word at a time, from its program to its end (a new line not after a "\", "`", "|", ";", "&", "("
 * or ")").
 */
function commandLines(s: string): string {
  const v = values(s);
  const WORD = /[^\s`|;&()]+|[\n`|;&()]/g;
  let out = '', last = 0;
  // the program in effect, whether its `after` word came, whether its connect string came, and whether the last word
  // was a "\" that carries the command on to the next line
  let cli: Cli | undefined, after = false, connected = false, carried = false;
  // for a program that sets secrets: 1 after "secrets", 2 after "secrets set"; and whether a secret's name came
  let setting = 0, named = false;
  /** A flag that takes the next word: where its secret starts and ends from where that word starts. */
  let pending: ((at: number) => [number, number]) | null = null;
  /** Blanks from `from` to `to`, and reads on after `to`: a value's words are never read again as flags. */
  const blank = ([from, to]: [number, number]) => {
    if (to > from) { out += s.slice(last, from) + HIDDEN; last = to; }
    WORD.lastIndex = Math.max(WORD.lastIndex, to);
  };
  const whole = (at: number): [number, number] => [at, v.long(at)];
  /** "user<sep>password": the password, or nothing when there is no `sep` (curl then asks for it). */
  const userPass = (sep: string) => (at: number): [number, number] => {
    const e = v.long(at);
    for (let k = at; k < e; k++) if (s[k] === sep) return [k + 1, e];
    return [e, e];
  };
  for (let m; (m = WORD.exec(s)); ) {
    const t = m[0], i = m.index;
    if (t === '\\') { carried = true; continue; }
    if (t === '\n' && carried) { carried = false; continue; }
    carried = false;
    if (t.length === 1 && '\n`|;&()'.includes(t)) { cli = undefined; pending = null; setting = 0; continue; }
    // a word's own opening quotes and markdown: '"-p' is "-p", "**mysql" is "mysql"
    const lead = /^["'“‘*]*/.exec(t)![0].length, w = t.slice(lead);
    const want = pending;
    pending = null;
    if (want && w && !/^[-<>]/.test(w) && !NOT_A_VALUE.has(trimEnd(w, '.,;:!?').toLowerCase())) { blank(want(i)); continue; }
    if (w.startsWith('-')) {
      // "--password=X" has its value after the "="; a flag alone ('"--password"', with its closing quote) has it next
      const eq = w.indexOf('='), alone = eq <= 1, flag = alone ? trimEnd(w, '"\'”’*') : w.slice(0, eq), at = i + lead + eq + 1;
      if (secretOption(flag)) {
        if (alone) pending = whole;
        else blank(whole(at));
        continue;
      }
      // "gh secret set NAME --body X", "-b X", "-bX"
      if (setting === 2 && (flag === '-b' || flag === '--body')) {
        if (alone) pending = whole;
        else blank(whole(at));
        continue;
      }
      if (setting === 2 && alone && /^-b[^-]/.test(w)) { blank(whole(i + lead + 2)); continue; }
      if (!cli || (cli.after && !after)) continue;
      // a flag alone takes the next word; "-uadmin:X" and "-pX" carry their value in the same word
      const user = cli.user?.find(f => flag === f) ?? cli.user?.find(f => f.length === 2 && w.startsWith(f));
      if (user) {
        const take = userPass(cli.sep!);
        if (flag !== user) blank(take(i + lead + user.length));
        else if (alone) pending = take;
        else blank(take(at));
        continue;
      }
      const pass = cli.flags?.find(f => flag === f) ?? (cli.attached ? cli.flags?.find(f => w.startsWith(f)) : undefined);
      if (pass) {
        if (flag !== pass) blank(whole(i + lead + pass.length));
        else if (alone) pending = whole;
        else blank(whole(at));
      }
      continue;
    }
    if (cli?.secrets) {
      // "secrets set NAME VALUE", "NAME=VALUE": every value after the first name; prose ("… set to add one") ends it
      if (setting === 2) {
        if (/^[<>]/.test(w) || NOT_A_VALUE.has(trimEnd(w, '.,;:!?').toLowerCase())) { setting = 0; continue; }
        const eq = w.indexOf('=');
        if (eq > 0) blank(whole(i + lead + eq + 1));
        else if (named) blank(whole(i + lead));
        else named = true;
        continue;
      }
      if (/^secrets?$/i.test(w)) { setting = 1; continue; }
      if (setting === 1 && /^(?:set|add)$/i.test(w)) { setting = 2; named = false; continue; }
      setting = 0;
    }
    const program = CLIS.get(w.slice(w.lastIndexOf('/') + 1));
    if (program) { cli = program; after = connected = false; setting = 0; continue; }
    if (cli?.after && w === cli.after) after = true;
    else if (cli?.connect && !connected) {
      connected = true;
      // "scott/tiger@orcl": the password runs from the "/" to the "@"; "/ as sysdba" and "/nolog" have none
      const k = w.indexOf('/');
      if (k > 0) {
        const from = i + lead + k + 1, e = v.long(i + lead);
        let to = from;
        while (to < e && s[to] !== '@') to++;
        blank([from, to]);
      }
    }
  }
  return out + s.slice(last);
}

// ---------- what the rules read ----------

/** Signs that look like "=" or ":" but NFKC leaves as they are: the ratio sign, modifier letters, other scripts' marks. */
const LOOKALIKE: Record<string, string> = {
  '∶': ':', '꞉': ':', '˸': ':', 'ː': ':', '։': ':', '׃': ':', '፡': ':', '⁚': ':', 'ꓽ': ':', '᛬': ':',
  '꞊': '=', '᐀': '=', '゠': '=', '⹀': '=', '꓿': '=', '≔': ':=',
};
const LOOKALIKES = new RegExp(`[${Object.keys(LOOKALIKE).join('')}]`, 'u');
/** Characters nobody sees (zero-width ones, the soft hyphen, the word joiner, direction marks), a lone half of a character pair, and what head() makes of one. */
const INVISIBLE = /[\p{Default_Ignorable_Code_Point}\p{Cs}�]/u;
const INVISIBLES = new RegExp(INVISIBLE.source, 'gu');
/** Characters that go with the one before them: combining marks, half-width kana's voicing marks, Hangul vowels and finals. */
const JOINS = String.raw`\p{M}ﾞﾟᅠ-ᇿힰ-퟿`;
const JOINER = new RegExp(`[${JOINS}]`, 'uy');
/**
 * One character and at most 31 of the ones that go with it. NFKC puts marks in order in time that grows faster than
 * their number, so a longer run of them is read 32 at a time; no writing system puts that many on one letter.
 */
const CLUSTER = new RegExp(`[\\s\\S][${JOINS}]{0,31}`, 'uy');
const LONG_MARKS = new RegExp(`[${JOINS}]{32}`, 'u');
/** What the rules read differently: any character past ASCII, and the start of an escape. */
const SPECIAL = /[^\x00-\x7f]|%[0-9A-Fa-f]{2}|&(?:#[xX]?[0-9A-Fa-f]|[A-Za-z]{2,8};)|\\[ux][0-9A-Fa-f]{2}/;
const NEXT_SPECIAL = /[^\x00-\x7f]|[%&\\]/g;
const ASCII = /[\x00-\x7f]/g;
/** HTML's names for signs, quotes and spaces: "&equals;", "&colon;", "&quot;". */
const ENTITIES: Record<string, string> = {
  quot: '"', apos: "'", amp: '&', lt: '<', gt: '>', nbsp: ' ', equals: '=', colon: ':', semi: ';', comma: ',', period: '.',
  excl: '!', quest: '?', num: '#', percnt: '%', lpar: '(', rpar: ')', sol: '/', bsol: '\\', lsqb: '[', rsqb: ']', lcub: '{',
  rcub: '}', grave: '`', lowbar: '_', verbar: '|', vert: '|', ast: '*', plus: '+', dollar: '$', commat: '@', hyphen: '-',
  dash: '-', ndash: '–', mdash: '—', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', laquo: '«', raquo: '»', Tab: '\t', NewLine: '\n',
};
const NUMERIC_ENTITY = /&#(?:[xX]([0-9A-Fa-f]{1,6})|(\d{1,7}));?/y, NAMED_ENTITY = /&([A-Za-z]{2,8});/y;
const JSON_ESCAPE = /\\u([0-9A-Fa-f]{4})(?:\\u([dD][c-fC-F][0-9A-Fa-f]{2}))?|\\x([0-9A-Fa-f]{2})/y;

/**
 * A character as the rules read it: none when nobody sees it, a look-alike as its sign, anything else in NFKC. A
 * character NFKC makes more than three characters longer ("ﷺ" is 18) stands for words, not a sign or a letter, and is
 * read as it is, so the reading is never more than four times as long as the text.
 */
const folded = new Map<string, string>();
function fold(c: string): string {
  let f = folded.get(c);
  if (f === undefined) {
    const seen = c.replace(INVISIBLES, '');
    f = LOOKALIKE[seen] ?? seen.normalize('NFKC');
    if (f.length > seen.length + 3) f = seen;
    if (c.length <= 2 && folded.size < 4096) folded.set(c, f);
  }
  return f;
}
/** A code point, or -1 when it isn't one: a half of a pair, or past the last. */
const codePoint = (n: number) => (n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff) ? -1 : n);
/** A byte written "%XX" at `i`, or -1. */
function percentByte(t: string, i: number) {
  if (t[i] !== '%') return -1;
  const n = parseInt(t.slice(i + 1, i + 3), 16);
  return /^[0-9A-Fa-f]{2}$/.test(t.slice(i + 1, i + 3)) ? n : -1;
}
/**
 * The character an escape at `i` stands for, and how long the escape is: a URL's "%3D" (and a character's UTF-8 bytes
 * "%EF%BC%9D"), HTML's "&#61;", "&#x3d;" and "&equals;", JSON's "=" (and a pair "😀") and "\x3d". It
 * is read once: "%253D" is "%3D", never "=". Null when no escape starts there.
 */
function escapeAt(t: string, i: number): [string, number] | null {
  const c = t[i];
  if (c === '%') {
    const b0 = percentByte(t, i);
    if (b0 < 0) return null;
    if (b0 < 0x80) return [String.fromCharCode(b0), 3];
    const n = b0 >= 0xf0 && b0 <= 0xf4 ? 4 : b0 >= 0xe0 && b0 < 0xf0 ? 3 : b0 >= 0xc2 && b0 < 0xe0 ? 2 : 0;
    if (!n) return null;
    let cp = b0 & (0xff >> (n + 1));
    for (let k = 1; k < n; k++) {
      const b = percentByte(t, i + 3 * k);
      if (b < 0x80 || b > 0xbf) return null;
      cp = (cp << 6) | (b & 0x3f);
    }
    return cp >= [0, 0, 0x80, 0x800, 0x10000][n] && codePoint(cp) >= 0 ? [String.fromCodePoint(cp), 3 * n] : null;
  }
  if (c === '&') {
    NUMERIC_ENTITY.lastIndex = NAMED_ENTITY.lastIndex = i;
    const m = NUMERIC_ENTITY.exec(t);
    if (m) {
      const cp = codePoint(m[1] ? parseInt(m[1], 16) : Number(m[2]));
      return [cp > 0 ? String.fromCodePoint(cp) : '�', m[0].length];
    }
    const e = NAMED_ENTITY.exec(t);
    return e && Object.hasOwn(ENTITIES, e[1]) ? [ENTITIES[e[1]], e[0].length] : null;
  }
  if (c === '\\') {
    JSON_ESCAPE.lastIndex = i;
    const m = JSON_ESCAPE.exec(t);
    if (!m) return null;
    if (m[3]) return [String.fromCharCode(parseInt(m[3], 16)), m[0].length];
    const hi = parseInt(m[1], 16);
    if (m[2] && hi >= 0xd800 && hi <= 0xdbff) return [String.fromCharCode(hi, parseInt(m[2], 16)), m[0].length];
    // a lone half of a pair is nothing; a pair's low half after a character that isn't its high half is read on its own
    return [hi >= 0xd800 && hi <= 0xdfff ? '' : String.fromCharCode(hi), 6];
  }
  return null;
}

/** The text as the rules read it, and where each of its characters starts in the text: -1 inside a character read as more than one. */
interface Reading { text: string; at: number[] | null }

/**
 * The text as the rules read it. Escapes are read as what they stand for, once ("%3D", "&#61;", "=" as "="); a
 * character nobody sees is left out ("pass​word" is "password"); and every other character past ASCII, with the
 * marks that go with it, is read in NFKC, so a full-width "＝" or "：" is "=" or ":" and "ｐａｓｓｗｏｒｄ" is
 * "password", or as the sign it looks like ("∶", "꞉", "﹦"). `at` maps each character read back to the text.
 */
function readable(text: string): Reading {
  if (!SPECIAL.test(text)) return { text, at: null };
  const out: string[] = [], at: number[] = [];
  const emit = (s: string, from: number) => {
    if (!s) return;
    out.push(s);
    at.push(from);
    for (let k = 1; k < s.length; k++) at.push(-1);
  };
  const n = text.length;
  let i = 0;
  while (i < n) {
    NEXT_SPECIAL.lastIndex = i;
    let j = NEXT_SPECIAL.exec(text)?.index ?? n;
    // an ASCII letter with marks after it is read with them: "n" and "̃" are "ñ"
    JOINER.lastIndex = j;
    if (j > i && j < n && JOINER.test(text)) j--;
    if (j > i) {
      out.push(text.slice(i, j));
      for (let k = i; k < j; k++) at.push(k);
      i = j;
      continue;
    }
    const esc = escapeAt(text, i);
    if (esc) { emit(fold(esc[0]), i); i += esc[1]; continue; }
    // a run past ASCII that NFKC keeps as it is, with nothing unseen or look-alike in it, is read as it is
    ASCII.lastIndex = i + 1;
    const k = text.charCodeAt(i) < 0x80 ? i : ASCII.exec(text)?.index ?? n;
    if (k > i) {
      const run = text.slice(i, k);
      if (!INVISIBLE.test(run) && !LOOKALIKES.test(run) && !LONG_MARKS.test(run) && run.normalize('NFKC') === run) {
        out.push(run);
        for (let p = i; p < k; p++) at.push(p);
        i = k;
        continue;
      }
    }
    // one character, with the marks that go with it, at a time
    const end = Math.max(k, i + 1);
    while (i < end) {
      CLUSTER.lastIndex = i;
      const c = CLUSTER.exec(text)![0];
      emit(fold(c), i);
      i += c.length;
    }
  }
  at.push(n);
  return { text: out.join(''), at };
}

/**
 * Blanks every secret-looking value in a piece of text: keys and tokens, KEY=value values, URL credentials and query
 * strings, passwords on a command line, passwords named in words in other languages, and a secret right after its name.
 * It keeps the text between blanks; what a label or a thought shows ends at the first blank (upToBlank).
 *
 * The rules read the text twice: as it was written, then as readable() gives it, with escapes decoded, unseen
 * characters left out, and full-width and look-alike signs taken as the signs they look like. The first reading keeps
 * a value whose escapes are what make it look like a secret ("the password p%20ss works") from reading as plain words.
 * Up to the first change the second reading makes, the text comes back as the first left it; past it, as the rules
 * read it, which is never shown. With no change, it comes back as it was.
 */
export function redact(text: string): string {
  if (!SPECIAL.test(text)) return blankAll(text);
  return reread(blankAll(text));
}

/** The second reading: the rules on readable()'s copy, and what they change put back in place in `text`. */
function reread(text: string): string {
  const { text: read, at } = readable(text);
  const s = blankAll(read);
  if (!at || s === read) return at ? text : s;
  let d = 0;
  while (d < s.length && s[d] === read[d]) d++;
  // back to where a character of the text starts, so no part of one read as several shows as written
  while (d > 0 && at[d] < 0) d--;
  return text.slice(0, at[d]) + s.slice(d);
}

function blankAll(text: string): string {
  let s = text;
  for (const re of TOKENS) s = s.replace(re, HIDDEN);
  s = s.replace(JWT, m => (m.includes('.') ? HIDDEN : m));
  // an Authorization header's scheme and its credentials. After "Token" in a sentence, only a value that looks like one
  // ("token bucket" stays); after "Authorization: Token", or one of 16 characters or more, any value
  s = s.replace(/\b(Bearer|Basic|Token)(\s+)([A-Za-z0-9._~+/=-]{6,})/gi, (m, scheme: string, space: string, value: string, at: number, all: string) =>
    (/^token$/i.test(scheme) && !looksSecret(value) && value.length < 16 && !HEADER.test(all.slice(Math.max(0, at - 24), at)) ? m : `${scheme}${space}${HIDDEN}`));
  // a URL's user and password, then its query string and fragment
  s = s.replace(URL_USER, (m, scheme: string, user?: string) => (user ? `${scheme}://${HIDDEN}@` : m));
  s = s.replace(URL_QUERY, (m, scheme: string, rest?: string, query?: string) => (query ? `${scheme}://${rest}?${HIDDEN}` : m));
  // a query string without its URL: every value
  s = s.replace(/([?&][\w.[\]-]+=)[^\s&#"'`]+/g, `$1${HIDDEN}`);
  // a password given to a command: "--password X", "mysql -pX", "sshpass -p X", "curl -u user:X"
  s = commandLines(s);
  // KEY=value as in an env file, a value named like a secret, one said in words or right after its name, and a
  // password before an "@"
  s = blankValues(s, NAMED, named);
  s = blankValues(s, SAID, said);
  s = blankValues(s, NEAR, near);
  s = blankValues(s, NEAR_CAMEL, near);
  s = userinfo(s);
  // long random-looking runs (a key or a base64 blob); a path is judged one folder at a time
  s = s.replace(/[A-Za-z0-9+/=_-]{20,}/g, run => {
    // a path has words between its slashes; a key that happens to start with a slash has none
    if (/^[/~]/.test(run) && run.split('/').some(p => /^[A-Za-z][a-z]{2,}(?:[_-][a-z0-9]+)*$/.test(p) && /[aeiouy]/i.test(p))) return run.split('/').map(p => (randomish(p) ? HIDDEN : p)).join('/');
    return randomish(run) ? HIDDEN : run;
  });
  return s;
}

/**
 * Text drawn on one line: control characters and line breaks are a space; characters nobody sees (zero-width ones,
 * the soft hyphen, the word joiner, direction marks, variation selectors, tag characters) are left out, so
 * "pass\u200bword" is the word it looks like and nothing unseen is carried along; and spaces are collapsed.
 */
const oneLine = (s: string) => s.replace(/\p{Default_Ignorable_Code_Point}+/gu, '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim();

/** Cuts text to `max` characters, ending in "…" when it was longer. */
function cut(s: string, max: number) {
  const chars = [...s];
  return chars.length <= max ? s : `${chars.slice(0, max - 1).join('').trimEnd()}…`;
}

/** Characters a key, a token or a "user:password@" is made of: a long value is never cut between two of them. */
const KEY_CHAR = /[\w+/=.~%:@-]/;

/**
 * Only the start of a long value is read, and a lone half of a character pair reads as U+FFFD. The word cut off at the
 * end is dropped, so no piece of a secret too short for the rules to know slips through: back to the last space, or
 * with none, to the last character no key holds. One long run with neither keeps its start, which lies thousands of
 * characters before its cut end, far past anything shown.
 */
function head(text: unknown): string {
  const s = typeof text === 'string' ? text : text === undefined || text === null ? '' : String(text);
  if (s.length <= READ_MAX) return s.toWellFormed();
  const start = s.slice(0, READ_MAX);
  let i = start.length;
  while (i > 0 && !/\s/.test(start[i - 1])) i--;
  if (!i) { i = start.length; while (i > 0 && KEY_CHAR.test(start[i - 1])) i--; }
  return (i ? start.slice(0, i) : start).toWellFormed();
}

/**
 * Fails closed: a piece of text shown ends at its first blank, with "…" when anything came after it. However a value
 * is shaped (its tail on the next line, past a quote or a sign no rule knows), none of it can show after the blank.
 */
function upToBlank(s: string): string {
  const b = s.indexOf(HIDDEN);
  if (b < 0) return s;
  const end = b + HIDDEN.length;
  return /\S/.test(s.slice(end)) ? `${s.slice(0, end)}…` : s.slice(0, end);
}

/** A free-text value on one line, redacted and ended at its first blank, at any length. */
const plain = (text: unknown) => upToBlank(oneLine(redact(oneLine(head(text)))));

/** A free-text value as a label shows it: one line, redacted, ended at its first blank, at most `max` characters. */
export function clean(text: unknown, max: number): string {
  return cut(plain(text), max);
}

/** A free-text value in quotes, or nothing when it is empty. */
const quoted = (text: unknown, max = 40) => { const s = clean(text, max); return s ? `"${s}"` : ''; };

// ---------- paths ----------

/** Where a path is: the project whose checkout holds it and the path inside it, or the path from ~. */
export function placeOf(path: string, places: Places = {}): { project: string | null; rel: string } {
  let p = path.trim();
  if (p === '~' || p.startsWith('~/')) p = places.home ? places.home + p.slice(1) : p;
  else if (!isAbsolute(p) && places.cwd) p = resolve(places.cwd, p);
  else if (isAbsolute(p)) p = resolve(p);
  const inside = (root: string) => p === root || p.startsWith(root.endsWith('/') ? root : `${root}/`);
  const project = [...(places.projects ?? [])].filter(x => x.path && inside(resolve(x.path))).sort((a, b) => b.path.length - a.path.length)[0];
  if (project) return { project: project.name, rel: p.slice(resolve(project.path).length).replace(/^\/+/, '') };
  if (places.home && inside(places.home)) return { project: null, rel: `~${p.slice(places.home.length)}` || '~' };
  return { project: null, rel: p };
}

/** A path shortened to `max` characters, keeping its end: "…/src/policy.ts". */
function shortPath(rel: string, max: number) {
  if ([...rel].length <= max) return rel;
  const parts = rel.split('/');
  let out = parts.pop() ?? '';
  while (parts.length && out.length + parts[parts.length - 1].length + 3 <= max) out = `${parts.pop()}/${out}`;
  return [...out].length + 2 > max ? `…${[...out].slice(-(max - 1)).join('')}` : `…/${out}`;
}

const isEnv = (name: string) => /^\.env(\..*)?$/i.test(name) || /\.env$/i.test(name);

/**
 * A path as a label shows it: redacted whole first, then shortened from its start. Shortened first, a key in a long
 * file name would lose the "sk-" or "ghp_" it is known by, and its tail would show.
 */
const shownPath = (rel: string, max: number) => cut(shortPath(plain(rel), max), max);

/** A file or folder for a label: "src/policy.ts in my-app", "my-app", "~/notes/x.md", or "the .env in my-app". */
function pathWords(path: unknown, places: Places, max = 56): string {
  if (typeof path !== 'string' || !path.trim()) return '';
  const { project, rel } = placeOf(oneLine(head(path)), places);
  const name = rel.split('/').pop() ?? '';
  if (isEnv(name)) {
    // the file is named and where it is, nothing of what is in it
    const dir = rel.split('/').slice(0, -1).join('/');
    const at = project ? (dir ? `${project}/${dir}` : project) : dir || '/';
    return `the ${clean(name, 24)} in ${shownPath(at, max - 10)}`;
  }
  if (project) {
    const p = clean(project, 24);
    return rel ? `${shownPath(rel, Math.max(16, max - p.length - 4))} in ${p}` : p;
  }
  return shownPath(rel, max);
}

/** The host of a web address, without its user, password, path or query: "example.com". */
function hostOf(url: unknown): string {
  if (typeof url !== 'string' || !url.trim()) return '';
  const raw = oneLine(head(url));
  for (const u of [raw, `https://${raw}`]) {
    try {
      const host = new URL(u).hostname;
      if (host) return clean(host.replace(/^\[|\]$/g, ''), 48);
    } catch { /* not a URL; try with a scheme */ }
  }
  return '';
}

// ---------- labels ----------

const num = (n: unknown) => (typeof n === 'number' && Number.isInteger(n) && n >= 0 ? String(n) : '');
/**
 * A project, address or service name: plain characters only, short. Secrets are blanked before any character is
 * dropped, so "PASSWORD=hunter2" can't lose its "=" and show its value.
 */
const name = (s: unknown, max = 24) => cut(oneLine(plain(typeof s === 'string' ? s : '').replace(/[^\w.@:+ •…-]/g, '')), max);

/** Who an address is, in words: "the my-app lead", "the nova watcher". */
function who(addr: unknown): string {
  if (typeof addr !== 'string') return 'someone';
  const a = parseAddress(addr.trim());
  if (a.kind === 'lead') return `the ${name(a.project)} lead`;
  if (a.kind === 'watcher') return `the ${name(a.project)} watcher`;
  if (a.kind === 'agent') return `${name(a.project)} job ${a.jobId}'s ${name(a.key, 16)}`;
  if (a.kind === 'nova') return 'Nova';
  if (a.kind === 'ziad') return 'you';
  return name(addr, 30) || 'someone';
}

/** Connector services as people say them: "Slack", "Google Calendar". */
const SERVICES: Record<string, string> = { aws: 'AWS', github: 'GitHub', gmail: 'Gmail', gcal: 'Google Calendar', gdrive: 'Google Drive', 'google-calendar': 'Google Calendar', 'google-drive': 'Google Drive', 'microsoft-365': 'Microsoft 365', heygen: 'HeyGen', indeed: 'Indeed', linear: 'Linear', slack: 'Slack', sentry: 'Sentry', notion: 'Notion', jira: 'Jira', figma: 'Figma', openrouter: 'OpenRouter', stripe: 'Stripe', vercel: 'Vercel' };
/** A connector as people say it, when it is one Nova knows by name; anything else is just "a connector". */
const service = (v: unknown): string | null => { const k = typeof v === 'string' ? v.trim().toLowerCase() : ''; return Object.hasOwn(SERVICES, k) ? SERVICES[k] : null; };

/** What one browser action is doing, without anything typed into the page. */
function browserLabel(i: Record<string, unknown>): string {
  const host = hostOf(i.url);
  switch (i.action) {
    case 'goto': return host ? `Opening ${host} in the browser` : 'Opening a page in the browser';
    case 'tab_create': return host ? `Opening a browser tab on ${host}` : 'Opening a browser tab';
    case 'snapshot': return 'Looking at the page in the browser';
    case 'screenshot': return 'Taking a screenshot of the page';
    case 'click': return 'Clicking in the browser';
    case 'fill': case 'type': return 'Typing in the browser';
    case 'select': return 'Picking an option in the browser';
    case 'keypress': return 'Pressing a key in the browser';
    case 'hover': return 'Pointing at something in the browser';
    case 'scroll': return 'Scrolling the page';
    case 'wait': return 'Waiting for the page';
    case 'console': return "Reading the page's console";
    case 'network': return "Reading the page's requests";
    case 'back': return 'Going back in the browser';
    case 'forward': return 'Going forward in the browser';
    case 'reload': return 'Reloading the page';
    case 'tab_list': return 'Listing browser tabs';
    case 'tab_switch': return 'Switching browser tabs';
    case 'tab_close': return 'Closing a browser tab';
    default: return 'Using the browser';
  }
}

/** A tool's name in words, for a tool without its own label: "send message (Slack)". */
function friendly(tool: string): string {
  const t = head(tool);
  const m = /^mcp__(.+?)__(.+)$/.exec(t);
  // secrets go before "_" and "-" become spaces, so a key keeps the shape the rules know it by
  const words = (s: string) => plain(s).replace(/[_-]+/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').trim();
  if (!m) return name(words(t), 40) || 'a tool';
  const server = m[1].replace(/^claude_ai_/i, '');
  return cut(oneLine(`${words(m[2]).toLowerCase()} (${words(server)})`.replace(/[^\w.() •…-]/g, '')), 48) || 'a tool';
}

/**
 * A step's label in plain words, from the tool's name and input only: "Reading src/policy.ts in my-app",
 * "Searching my-app for "quillfeather"", "Mailing the my-app lead: "…"". A tool without its own label reads
 * "Using <its name>", with nothing from its input. Null without a tool name.
 */
export function stepLabel(tool: unknown, input: unknown, places: Places = {}): string | null {
  if (typeof tool !== 'string' || !tool.trim()) return null;
  const i = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const label = labelFor(tool.trim().replace(/^mcp__nova__/, ''), i, places) ?? `Using ${friendly(tool.trim())}`;
  // well-formed whatever went in: Swift's JSONDecoder rejects a whole state over one lone half of a character pair
  return cut(oneLine(label), STEP_MAX).toWellFormed();
}

function labelFor(tool: string, i: Record<string, unknown>, places: Places): string | null {
  const where = (p: unknown) => pathWords(p, places);
  const scope = (p: unknown) => (typeof p === 'string' && p.trim() ? where(p) : '');
  switch (tool) {
    // ---- Claude Code's own tools ----
    case 'Read': { const p = where(i.file_path); return p ? `Reading ${p}` : 'Reading a file'; }
    case 'Grep': {
      const s = scope(i.path), q = quoted(i.pattern);
      return `Searching${s ? ` ${s}` : ''}${q ? ` for ${q}` : ''}`;
    }
    case 'Glob': {
      const s = scope(i.path), q = quoted(i.pattern);
      return `Finding files${q ? ` like ${q}` : ''}${s ? ` in ${s}` : ''}`;
    }
    case 'LS': { const s = scope(i.path); return s ? `Listing ${s}` : 'Listing a folder'; }
    case 'TodoWrite': return 'Updating its to-do list';
    case 'WebFetch': { const h = hostOf(i.url); return h ? `Reading ${h}` : 'Reading a web page'; }
    case 'WebSearch': { const q = quoted(i.query, 48); return q ? `Searching the web for ${q}` : 'Searching the web'; }
    case 'Bash': return 'Running a command';
    case 'BashOutput': case 'TaskOutput': return 'Checking on a command';
    case 'KillShell': case 'KillBash': case 'TaskStop': return 'Stopping a command';
    case 'Edit': case 'MultiEdit': { const p = where(i.file_path); return p ? `Editing ${p}` : 'Editing a file'; }
    case 'Write': { const p = where(i.file_path); return p ? `Writing ${p}` : 'Writing a file'; }
    case 'NotebookEdit': { const p = where(i.notebook_path); return p ? `Editing ${p}` : 'Editing a notebook'; }
    case 'Agent': case 'Task': { const d = quoted(i.description, 40); return d ? `Starting a helper: ${d}` : 'Starting a helper'; }
    case 'ToolSearch': return 'Looking up a tool';
    case 'Skill': return 'Using a skill';
    case 'StructuredOutput': return 'Handing in its report';
    // ---- Nova's own tools ----
    // the owner's go-ahead (start_now), their words (owner_said) and their reasons are never shown: only what the step does
    case 'give_objective': { const p = name(i.project); return `${i.start_now === true ? 'Starting' : 'Proposing'} an objective${p ? ` for ${p}` : ''}${num(i.pr_number) ? ` on #${num(i.pr_number)}` : ''}`; }
    case 'open_as_draft': {
      const whose = num(i.objective_id) ? `objective #${num(i.objective_id)}'s` : num(i.job_id) ? `job ${num(i.job_id)}'s` : 'a';
      return `Opening ${whose} pull request ${i.draft === false ? 'ready for review' : 'as a draft'}`;
    }
    case 'make_draft': return num(i.pr_number) ? `Turning #${num(i.pr_number)} into a draft` : 'Opening a pull request as a draft';
    case 'start_objective': return num(i.objective_id) ? `Starting objective #${num(i.objective_id)}` : 'Starting an objective';
    case 'stop_objective': return num(i.objective_id) ? `Stopping objective #${num(i.objective_id)}` : 'Stopping an objective';
    case 'push': {
      const p = name(i.project), b = clean(i.branch, 40);
      return b ? `Pushing ${b}${p ? ` from ${p}` : ''}` : p ? `Pushing ${p}'s current branch` : 'Pushing a branch';
    }
    case 'list_jobs': { const p = name(i.project); return p ? `Listing ${p}'s jobs` : 'Listing the jobs'; }
    case 'job_status': return num(i.job_id) ? `Checking job ${num(i.job_id)}` : 'Checking a job';
    case 'read_board': return num(i.job_id) ? `Reading job ${num(i.job_id)}'s board` : 'Reading a job board';
    case 'read_mail': return 'Reading its mail';
    case 'running_tasks': return "Looking at the project's other tasks";
    case 'tell_expert': { const s = quoted(i.subject, 36); return `Messaging job ${num(i.job_id) ?? 'another task'}'s expert${s ? `: ${s}` : ''}`; }
    case 'post_project': return i.kind === 'decision' ? 'Posting a decision to the project board' : 'Posting to the project board';
    case 'read_project_board': return 'Reading the project board';
    case 'send_mail': { const s = quoted(i.subject, 36); return `Mailing ${who(i.to)}${s ? `: ${s}` : ''}`; }
    case 'answer_lead': return i.whose === 'nova' ? `Deciding a question for ${who(i.to)}` : `Passing your answer to ${who(i.to)}`;
    case 'answer_task': return i.whose === 'nova' ? `Deciding an expert's question${num(i.step_id) ? ` (step ${num(i.step_id)})` : ''}` : `Passing your answer to an expert${num(i.step_id) ? ` (step ${num(i.step_id)})` : ''}`;
    case 'tell_task': return num(i.objective_id) ? `Giving objective #${num(i.objective_id)}'s task more to do` : "Giving an objective's task more to do";
    case 'rerun_checks': return num(i.job_id) ? `Running job ${num(i.job_id)}'s checks again` : "Running a task's checks again";
    // the lead's plan (src/coordinator.ts): Nova's decision, and the lead's own tools
    case 'approve_plan': return `${i.approve === false ? 'Asking for changes to' : 'Approving'} the lead's plan${num(i.plan_id) ? ` ${num(i.plan_id)}` : ''}`;
    case 'submit_plan': return Array.isArray(i.slices) ? `Sending Nova a plan of ${i.slices.length} slice${i.slices.length === 1 ? '' : 's'}` : 'Sending Nova a plan';
    case 'start_slice': return typeof i.key === 'string' && /^[a-z0-9][a-z0-9-]{0,29}$/.test(i.key) ? `Starting slice ${i.key}` : 'Starting a slice';
    case 'lead_status': return 'Reading its plan and its slices';
    case 'cancel_job': return num(i.job_id) ? `Cancelling job ${num(i.job_id)}` : 'Cancelling a job';
    case 'approvals': return 'Checking the approvals waiting for you';
    case 'merge_when_green': return num(i.pr_number) ? `Ordering #${num(i.pr_number)} merged once its checks pass` : 'Ordering a merge once its checks pass';
    // none of gh's arguments: a body, a query or a path could be anything
    case 'github': return 'Asking GitHub';
    case 'artifact': return i.action === 'list' ? 'Listing your artifacts' : 'Reading an artifact';
    // the tool, its arguments and the owner's words stay out: only which connector, by a name Nova knows
    case 'connector': { const s = service(i.service); return i.action === 'tools' ? (s ? `Looking at ${s}'s tools` : "Looking at a connector's tools") : `Asking ${s ?? 'a connector'}`; }
    // the owner's words and the comment's text stay out: only which issues, and the state's name, redacted like a project's
    case 'linear_update': {
      const keys = (Array.isArray(i.issues) ? i.issues : []).filter((k): k is string => typeof k === 'string' && /^[A-Za-z][A-Za-z0-9]{1,6}-\d{1,7}$/.test(k.trim()));
      const what = keys.length === 1 ? keys[0].trim().toUpperCase() : keys.length ? `${keys.length} issues` : 'issues';
      const to = name(i.state, 24);
      return to ? `Moving ${what} to ${to} in Linear` : i.comment ? `Commenting on ${what} in Linear` : `Changing ${what} in Linear`;
    }
    // the task's text stays out: only whether it is read-only, and the session when it reads as a plain name
    case 'vm_task': { const s = typeof i.session === 'string' && /^[\w .()-]{1,60}$/.test(i.session) ? ` to ${i.session}` : ''; return `Sending a ${i.read_only === false ? '' : 'read-only '}task${s} through the desk`; }
    // what the owner said, the note's text and its evidence or reason stay out: only what kind of note it is, and where
    case 'remember': { const p = name(i.project); return `Noting ${i.kind === 'habit' ? 'a habit of yours' : 'one of your rules'}${p ? ` on ${p}` : ''}`; }
    case 'forget': return num(i.id) ? `Dropping note #${num(i.id)}` : 'Dropping a note';
    case 'offer_choices': return 'Waiting for your choice';
    case 'settle_question': return num(i.id) ? `Marking question #${num(i.id)} answered` : 'Marking a question answered';
    // the words it looks for stay out, as they can be anything said in the chat
    case 'recall': return typeof i.words === 'string' && i.words.trim() ? 'Searching the older chat' : 'Reading the chat of past days';
    case 'hand_over': return 'Taking your message to a full turn';
    case 'summon_nova': return 'Bringing Nova in';
    // a task's title and notes stay out: only its context, or its key
    case 'list_tasks': { const c = name(i.context); return c ? `Reading your ${c} tasks` : 'Reading your tasks'; }
    case 'add_task': { const c = name(i.context); return c ? `Adding a task to ${c}` : 'Adding a task'; }
    case 'edit_task': return typeof i.key === 'string' && /^[A-Za-z]{2,7}-\d{1,7}$/.test(i.key.trim()) ? `Changing ${i.key.trim().toUpperCase()}` : 'Changing a task';
    case 'browser': return browserLabel(i);
    default: return null;
  }
}

/**
 * The first sentence of a thinking summary, at most THOUGHT_MAX characters and redacted like a label. The summary ends
 * at its first blank, with "…" when anything came after it, so no later line or sentence can show: not a key's tail
 * wrapped onto the next line, and not the rest of a value no rule knows the end of. Null for empty thinking, or one
 * with nothing left before its first blank.
 */
export function thoughtLine(text: unknown): string | null {
  if (typeof text !== 'string') return null;
  // secrets go first, so a sentence break inside one (a JWT's dots) can't hide it
  const all = redact(head(text));
  const b = all.indexOf(HIDDEN), end = b + HIDDEN.length;
  const kept = (b < 0 ? all : all.slice(0, end))
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    .replace(/\*\*|__|`/g, '')
    .split('\n').map(l => l.replace(/^\s*(?:#+|[-*>]|\d+[.)])\s+/, '').trim()).find(l => /[\p{L}\p{N}]/u.test(l.replaceAll(HIDDEN, ''))) ?? '';
  let first = /^(.+?[.!?…])(?=\s|$)/u.exec(oneLine(kept))?.[1] ?? oneLine(kept);
  if (b >= 0 && first.endsWith(HIDDEN) && /\S/.test(all.slice(end))) first += '…';
  const line = cut(first, THOUGHT_MAX).toWellFormed();
  return /[\p{L}\p{N}]/u.test(line.replaceAll(HIDDEN, '')) ? line : null;
}

// ---------- from an agent's run ----------

/**
 * The steps in one message of an agent's run: a label for each tool call and a line for each thinking summary. Only
 * assistant messages are read: tool results, file contents and the agent's own text never become a step. A helper's
 * messages (inside an Agent call) belong to the step that started it. `seen` skips a tool call already counted.
 */
export function stepsOf(message: unknown, places: Places = {}, seen?: Set<string>): Step[] {
  const m = message as { type?: string; parent_tool_use_id?: string | null; message?: { content?: unknown } } | null;
  if (m?.type !== 'assistant' || m.parent_tool_use_id) return [];
  const content = Array.isArray(m.message?.content) ? m.message.content : [];
  const out: Step[] = [];
  for (const c of content as { type?: string; id?: string; name?: string; input?: unknown; thinking?: unknown }[]) {
    if (c?.type === 'tool_use' || c?.type === 'server_tool_use') {
      if (typeof c.id === 'string' && seen) { if (seen.has(c.id)) continue; seen.add(c.id); }
      const label = stepLabel(c.name, c.input, places);
      if (label) out.push({ at: Date.now(), kind: 'step', label });
    } else if (c?.type === 'thinking') {
      const line = thoughtLine(c.thinking);
      if (line) out.push({ at: Date.now(), kind: 'thought', label: line });
    }
  }
  return out;
}

/** Hands each step in a message to `onStep` without waiting for it: a throw or a rejection inside it is ignored. */
export function reportSteps(message: unknown, onStep: (step: Step) => unknown, places: Places = {}, seen?: Set<string>) {
  let steps: Step[];
  try { steps = stepsOf(message, places, seen); } catch { return; }
  for (const s of steps) {
    try {
      const r = onStep(s);
      if (r && typeof (r as Promise<unknown>).then === 'function') (r as Promise<unknown>).then(undefined, () => {});
    } catch { /* a step never stops the run */ }
  }
}

/** Steps stored on a chat row, read back; anything unreadable is none. */
export function parseSteps(json: unknown): Step[] | null {
  if (typeof json !== 'string' || !json) return null;
  try {
    const v = JSON.parse(json);
    return Array.isArray(v) ? v.filter(s => s && typeof s.label === 'string' && (s.kind === 'step' || s.kind === 'thought')).map(s => ({ at: Number(s.at) || 0, kind: s.kind, label: s.label })) : null;
  } catch { return null; }
}
