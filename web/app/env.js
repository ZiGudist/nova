// Part 16: the .env panel above Nova's composer. The owner reads and edits a project's .env files here; the values stay
// between this page and the file: they never go into a message, and Nova and its agents never see them.
'use strict';
const ENVP = { project: null, path: null, doc: null, loaded: '', version: null, text: false, textValue: null, show: false };
const envPref = {
  get: k => { try { return localStorage.getItem('nova.env.' + k); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem('nova.env.' + k, v); } catch {} },
};
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
const envCurrent = () => ENVP.text ? (ENVP.textValue ?? '') : EnvLines.serialize(ENVP.doc);
const envDirty = () => !!ENVP.path && envCurrent() !== ENVP.loaded;
function envState(msg, kind, action) {
  const s = $('envStatus');
  s.className = 'env-status' + (kind ? ' ' + kind : '');
  s.replaceChildren(...(msg ? [el('span', null, msg)] : []));
  if (action) { const b = el('button', 'btn xs', action.label); b.type = 'button'; b.onclick = action.run; s.append(b); }
  $('envSave').disabled = !envDirty();
}
const envInput = (cls, value, label) => {
  const i = el('input', cls); i.type = 'text'; i.value = value; i.spellcheck = false;
  i.setAttribute('autocomplete', 'off'); i.setAttribute('autocapitalize', 'off'); i.setAttribute('aria-label', label);
  return i;
};
function drawEnv() {
  const b = $('envBody');
  $('envMode').textContent = ENVP.text ? 'Edit as rows' : 'Edit as text';
  $('envMode').disabled = !ENVP.path;
  if (ENVP.text) {
    const t = el('textarea', 'env-text' + (ENVP.show ? '' : ' masked')); t.id = 'envText'; t.spellcheck = false;
    t.setAttribute('autocomplete', 'off'); t.setAttribute('autocapitalize', 'off'); t.setAttribute('aria-label', ENVP.path);
    t.value = ENVP.textValue ?? '';
    t.oninput = () => { ENVP.textValue = t.value; envState(); };
    return b.replaceChildren(t);
  }
  const nodes = [];
  for (const r of ENVP.doc.rows) {
    if (r.removed || r.kind === 'blank') continue;
    if (r.kind !== 'var') { nodes.push(el('div', 'env-note', r.line)); continue; }
    const row = el('div', 'env-row');
    const k = envInput('env-k', r.key, 'Name'); k.oninput = () => { r.key = k.value; envState(); };
    const v = envInput('env-v' + (ENVP.show ? '' : ' masked'), r.value, `Value of ${r.key || 'the new variable'}`); v.oninput = () => { r.value = v.value; envState(); };
    const x = el('button', 'env-del', '×'); x.type = 'button'; x.title = `Remove ${r.key || 'this variable'}`;
    x.onclick = () => { r.removed = true; drawEnv(); envState(); };
    row.append(k, v, x);
    nodes.push(row);
  }
  const add = el('button', 'btn xs env-add', '+ Variable'); add.type = 'button';
  add.onclick = () => { ENVP.doc.rows.push({ kind: 'var', key: '', value: '', exported: false }); drawEnv(); envState(); [...b.querySelectorAll('.env-k')].pop()?.focus(); };
  nodes.push(add);
  b.replaceChildren(...nodes);
}
function envEmpty(msg) {
  Object.assign(ENVP, { path: null, doc: null, loaded: '', version: null, text: false, textValue: null });
  $('envBody').replaceChildren(el('div', 'env-empty', msg));
  $('envMode').disabled = true; $('envMode').textContent = 'Edit as text';
  envState('');
}
async function loadEnvFile(path) {
  try {
    const f = await api(`/api/env/file?project=${encodeURIComponent(ENVP.project)}&path=${encodeURIComponent(path)}`);
    const doc = EnvLines.parse(f.content);
    Object.assign(ENVP, { path: f.path, loaded: f.content, version: f.version, doc, text: doc.multiline, textValue: doc.multiline ? f.content : null });
    envPref.set('file.' + ENVP.project, f.path);
    drawEnv();
    envState(doc.multiline ? 'A value here runs over several lines, so this file opens as text.' : '');
  } catch (e) { envEmpty(`Couldn't open ${path}: ${e.message}`); }
}
async function loadEnvProject(key) {
  ENVP.project = key; envPref.set('project', key);
  const label = (S?.projects ?? []).find(p => p.key === key)?.label ?? key;
  const sel = $('envFile');
  let files;
  try { files = (await api(`/api/env?project=${encodeURIComponent(key)}`)).files; } catch (e) { sel.replaceChildren(); return envEmpty(`Couldn't list ${label}'s .env files: ${e.message}`); }
  sel.replaceChildren(...files.map(f => { const o = el('option', null, f.path); o.value = f.path; return o; }));
  sel.disabled = !files.length;
  if (!files.length) return envEmpty(`${label} has no .env files.`);
  const want = envPref.get('file.' + key);
  sel.value = files.some(f => f.path === want) ? want : files[0].path;
  await loadEnvFile(sel.value);
}
async function openEnv() {
  $('envPanel').hidden = false; $('envBtn').setAttribute('aria-expanded', 'true');
  const projects = S?.projects ?? [];
  $('envProject').replaceChildren(...projects.map(p => { const o = el('option', null, p.label); o.value = p.key; return o; }));
  if (!projects.length) { $('envFile').replaceChildren(); return envEmpty('No projects yet.'); }
  const want = ENVP.project ?? envPref.get('project');
  $('envProject').value = projects.some(p => p.key === want) ? want : projects[0].key;
  await loadEnvProject($('envProject').value);
  $('envBody').querySelector('input, textarea')?.focus();
}
const envLeave = () => !envDirty() || confirm(`Discard your changes to ${ENVP.path}?`);
function closeEnv() {
  if (!envLeave()) return;
  $('envPanel').hidden = true; $('envBtn').setAttribute('aria-expanded', 'false');
  // no value stays in the page once the panel is closed
  envEmpty('');
  $('envBody').replaceChildren();
  $('sayText').focus();
}
async function saveEnv() {
  if (!envDirty()) return;
  const bad = ENVP.text ? null : ENVP.doc.rows.find(r => r.kind === 'var' && !r.removed && !ENV_KEY.test(r.key));
  if (bad) return envState(bad.key ? `${bad.key} isn't a valid name` : 'Each variable needs a name', 'bad');
  const content = envCurrent();
  $('envSave').disabled = true; envState('Saving…');
  try {
    const r = await api(`/api/env/file?project=${encodeURIComponent(ENVP.project)}`, { method: 'PUT', body: JSON.stringify({ path: ENVP.path, content, version: ENVP.version }) });
    Object.assign(ENVP, { version: r.version, loaded: content });
    if (!ENVP.text) { ENVP.doc = EnvLines.parse(content); drawEnv(); }
    envState('Saved', 'ok');
  } catch (e) {
    if (/changed on disk/.test(e.message)) envState(`${ENVP.path} changed on disk since you opened it.`, 'bad', { label: 'Load it', run: () => { if (confirm(`Load the new ${ENVP.path}? Your changes here are dropped.`)) loadEnvFile(ENVP.path); } });
    else envState(`Couldn't save: ${e.message}`, 'bad');
  }
}
$('envBtn').onclick = () => $('envPanel').hidden ? openEnv() : closeEnv();
$('envClose').onclick = closeEnv;
$('envSave').onclick = saveEnv;
$('envProject').onchange = e => { if (!envLeave()) { e.target.value = ENVP.project; return; } loadEnvProject(e.target.value); };
$('envFile').onchange = e => { if (!envLeave()) { e.target.value = ENVP.path; return; } loadEnvFile(e.target.value); };
$('envShow').onchange = e => {
  ENVP.show = e.target.checked;
  for (const i of $('envBody').querySelectorAll('.env-v, .env-text')) i.classList.toggle('masked', !ENVP.show);
};
$('envMode').onclick = () => {
  if (!ENVP.path) return;
  if (ENVP.text) {
    const doc = EnvLines.parse(ENVP.textValue ?? '');
    if (doc.multiline) return envState('A value here runs over several lines, so this file stays as text.', 'bad');
    Object.assign(ENVP, { doc, text: false, textValue: null });
  } else Object.assign(ENVP, { textValue: EnvLines.serialize(ENVP.doc), text: true });
  drawEnv(); envState();
};
$('envPanel').addEventListener('keydown', e => {
  if (e.key === 'Escape') { e.stopPropagation(); closeEnv(); }
  else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') { e.preventDefault(); saveEnv(); }
});

