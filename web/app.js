/* Reliquary inspector client. Plain JS, no build step. */
const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clone = (x) => JSON.parse(JSON.stringify(x));

const S = {
  meta: null,
  rel: null,
  sample: null,
  fields: null,
  baseFields: null,
  baseBytes: null,
  bytes: null,
  diff: new Set(),
  desc: new Map(),
  attempt: 0,
  timer: null,
  buildSeq: 0,
  busy: false,
  schemaFields: [],
  readOnly: new Set()
};

function tokens(path) {
  const out = [];
  for (const part of String(path).split('.')) {
    const m = part.match(/^([^\[\]]+)((\[\d+\])*)$/);
    if (!m) throw new Error('bad path ' + path);
    out.push(m[1]);
    for (const d of (m[2].match(/\d+/g) || [])) out.push(Number(d));
  }
  return out;
}
function getPath(obj, path) {
  let cur = obj;
  for (const k of tokens(path)) { if (cur == null) return undefined; cur = cur[k]; }
  return cur;
}
function setPath(obj, path, value) {
  const t = tokens(path);
  let cur = obj;
  for (let i = 0; i < t.length - 1; i++) {
    if (cur[t[i]] == null) cur[t[i]] = typeof t[i + 1] === 'number' ? [] : {};
    cur = cur[t[i]];
  }
  cur[t[t.length - 1]] = value;
}
function normPath(p) { return String(p).replace(/\[\d+\]/g, '[]'); }
function descFor(path) {
  return S.desc.get(path) || S.desc.get(normPath(path)) || '';
}
function isReadOnly(path) { return S.readOnly.has(normPath(path)); }
function isBlob(v) { return typeof v === 'string' && v.length > 120; }
function b64ToBytes(b64) {
  const bin = atob(b64); const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function fmt(n) { return Number(n).toLocaleString('en-US'); }
function labelize(key) { return String(key).replace(/_/g, ' '); }
function humanDesc(path) {
  const d = descFor(path);
  return d ? ` title="${esc(d)}"` : '';
}

async function boot() {
  const meta = await (await fetch('/api/state')).json();
  S.meta = meta;
  S.schemaFields = meta.codecSchema?.fields || meta.format?.fields || [];
  S.readOnly = new Set(S.schemaFields.filter((f) => f.editable === false && f.path).map((f) => normPath(f.path)));
  S.desc = new Map();
  for (const f of S.schemaFields) if (f.path) S.desc.set(normPath(f.path), f.description || '');
  document.title = `Reliquary · ${meta.label} case`;
  $('#topCase').textContent = `CASE 001 · ${meta.label.toUpperCase()}`;
  $('#heroCase').textContent = meta.label.toUpperCase();
  $('#oracleLabel').textContent = meta.oracle || 'original app';
  $('#formatTitle').textContent = `${meta.format?.format_name || 'recovered format'} · ${S.schemaFields.length} fields`;
  $('#codecHash').textContent = (meta.verification?.codecSha256 || '').slice(0, 8) || '········';
  renderHero(meta);
  renderFileList(meta);
  const first = (meta.files && meta.files[0]?.rel) || 'train/000.cind';
  await loadSample(first);
}

function renderHero(meta) {
  const v = meta.verification || {};
  const c = meta.corpus || {};
  const chips = [
    `<span class="chip"><b>${esc(meta.format?.format_name || '—')}</b> recovered</span>`,
    `<span class="chip good"><b>${v.train?.passed ?? '—'}/${v.train?.total ?? '—'}</b> round-trip</span>`,
    `<span class="chip good"><b>${v.heldout?.passed ?? '—'}/${v.heldout?.total ?? '—'}</b> held out</span>`,
    `<span class="chip"><b>${fmt(c.trainFiles || 0)}</b> corpus files</span>`,
    `<span class="chip"><b>~${(Number(c.estTokens || 0) / 1e6).toFixed(2)}M</b> tokens / scout</span>`
  ];
  $('#heroChips').innerHTML = chips.join('');
  $('#heroSub').textContent = `${fmt(c.trainFiles || 0)} files in one request per scout. 5 scouts. No source, no docs. Now edit a file the original app has never seen.`;
  $('#sideCount').textContent = `${(c.trainFiles || 0) + (c.heldoutFiles || 0)} files`;
}

function renderFileList(meta) {
  const groups = [['TRAIN', meta.files || []], ['HELD OUT', meta.heldout || []]];
  $('#fileList').innerHTML = groups.map(([title, files]) => `
    <div class="file-group">
      <div class="file-group-title"><span>${title}</span><span>${files.length}</span></div>
      ${files.map((f) => {
        const name = f.rel.split('/').pop();
        const cls = `file-item${title === 'HELD OUT' ? ' heldout' : ''}${f.rel === S.rel ? ' active' : ''}`;
        return `<button class="${cls}" data-rel="${esc(f.rel)}" title="${esc(f.rel)} · ${f.bytes} bytes"><span class="fname">${esc(name)}</span><span class="fsize">${f.bytes >= 1024 ? (f.bytes / 1024).toFixed(1) + 'k' : f.bytes + 'b'}</span></button>`;
      }).join('')}
    </div>`).join('');
}

async function loadSample(rel) {
  S.rel = rel;
  S.buildSeq++;
  clearTimeout(S.timer);
  for (const b of document.querySelectorAll('.file-item')) b.classList.toggle('active', b.dataset.rel === rel);
  $('#byteTitle').textContent = rel;
  $('#fieldsForm').innerHTML = '';
  $('#inspectEmpty').style.display = '';
  $('#inspectEmpty').textContent = 'Reading bytes and parsing fields…';
  setOracleBusy('LOADING');
  try {
    const r = await fetch('/api/sample?rel=' + encodeURIComponent(rel));
    const j = await r.json();
    if (!r.ok || j.error) throw new Error(j.error || 'sample failed');
    if (S.rel !== rel) return;
    S.sample = j;
    S.fields = clone(j.fields);
    S.baseFields = clone(j.fields);
    S.baseBytes = b64ToBytes(j.bytesBase64);
    S.bytes = S.baseBytes;
    S.diff = new Set();
    if (j.schema?.fields?.length) {
      S.schemaFields = j.schema.fields;
      S.readOnly = new Set(S.schemaFields.filter((f) => f.editable === false && f.path).map((f) => normPath(f.path)));
      for (const f of S.schemaFields) if (f.path) S.desc.set(normPath(f.path), f.description || '');
    }
    renderForm();
    renderHex();
    updateByteStats();
    renderOracle({ valid: j.oracleValid, error: j.oracleError, oracle: j.oracle });
  } catch (e) {
    $('#inspectEmpty').textContent = 'Could not load sample: ' + e.message;
    renderOracle({ valid: false, error: e.message });
  }
}

/* ---------- form rendering ---------- */

function inputFor(path, value, opts = {}) {
  const cls = opts.cls || 'cell-input';
  const d = humanDesc(path);
  if (isReadOnly(path)) {
    const shown = typeof value === 'boolean' ? String(value) : String(value ?? '');
    return `<span class="ro-value"${d} title="${esc(shown)}">${esc(shown)}</span>`;
  }
  if (typeof value === 'boolean') {
    return `<input type="checkbox" class="${opts.checkCls || ''}" data-path="${esc(path)}" data-type="bool" ${value ? 'checked' : ''}${d}>`;
  }
  if (typeof value === 'number') {
    return `<input type="number" step="any" class="${cls}" data-path="${esc(path)}" data-type="number" value="${esc(value)}"${d}>`;
  }
  const s = value == null ? '' : String(value);
  return `<input type="text" class="${cls}" data-path="${esc(path)}" data-type="string" value="${esc(s)}" spellcheck="false"${d}>`;
}

function renderPrimitiveGrid(basePath, obj) {
  const entries = Object.entries(obj).filter(([k]) => !k.startsWith('_'));
  if (!entries.length) return '';
  return `<div class="field-grid">${entries.map(([k, v]) => {
    const path = basePath ? `${basePath}.${k}` : k;
    const d = descFor(path);
    if (v === null || v === undefined) {
      return `<div class="field"><label${humanDesc(path)}>${esc(labelize(k))}</label><div class="absent">absent in this file</div></div>`;
    }
    if (isBlob(v)) return `<div class="field wide"><label${humanDesc(path)}>${esc(labelize(k))}</label><div class="blob-field">opaque blob · ${fmt(v.length)} chars · preserved on save</div></div>`;
    if (Array.isArray(v)) {
      if (v.length === 0) return `<div class="field wide" data-arrpath="${esc(path)}">${renderArray(path, v)}</div>`;
      if (typeof v[0] === 'object' && v[0] !== null) return `<div class="field wide">${renderArray(path, v)}</div>`;
      if (v.length <= 32 && v.every((x) => typeof x !== 'object')) {
        const joined = v.join(', ');
        return `<div class="field wide"><label${d ? ` title="${esc(d)}"` : ''}>${esc(labelize(k))}</label><input type="text" data-path="${esc(path)}" data-type="csv" value="${esc(joined)}"><div class="hint">comma-separated values</div></div>`;
      }
      return `<div class="field wide"><label>${esc(labelize(k))}</label><div class="blob-field">${fmt(v.length)} values · preserved on save</div></div>`;
    }
    if (v && typeof v === 'object') {
      return `<div class="field wide"><label${d ? ` title="${esc(d)}"` : ''}>${esc(labelize(k))}</label>${renderPrimitiveGrid(path, v)}</div>`;
    }
    if (typeof v === 'boolean') {
      return `<div class="field bool"><input type="checkbox" data-path="${esc(path)}" data-type="bool" ${v ? 'checked' : ''}><label${humanDesc(path)}>${esc(labelize(k))}</label></div>`;
    }
    return `<div class="field"><label${humanDesc(path)}>${esc(labelize(k))}</label>${inputFor(path, v)}${d ? `<div class="hint" title="${esc(d)}">${esc(d)}</div>` : ''}</div>`;
  }).join('')}</div>`;
}

function emptyRowFor(path) {
  const prefix = path + '[]';
  const row = {};
  let found = false;
  for (const f of S.schemaFields) {
    const norm = normPath(f.path || '');
    if (!norm.startsWith(prefix + '.')) continue;
    const rest = norm.slice(prefix.length + 1);
    if (rest.includes('[]') || rest.includes('.')) continue;
    const type = String(f.type || '');
    row[rest] = /bool/i.test(type) ? false : /int|num|u8|u16|u32|u64|float|double/i.test(type) ? 0 : '';
    found = true;
  }
  return found ? row : null;
}

function renderArray(path, arr) {
  const d = descFor(path);
  const cols = [];
  for (const row of arr) {
    if (row && typeof row === 'object' && !Array.isArray(row)) {
      for (const k of Object.keys(row)) if (!cols.includes(k) && !k.startsWith('_') && !isBlob(row[k])) cols.push(k);
    }
  }
  const isObjArr = arr.length === 0 || (arr[0] && typeof arr[0] === 'object' && !Array.isArray(arr[0]));
  if (!isObjArr) return '';
  const head = `<div class="array-head"><div class="array-title"${d ? ` title="${esc(d)}"` : ''}>${esc(labelize(path.split('.').pop()))}<span>${arr.length} ${arr.length === 1 ? 'entry' : 'entries'}</span></div><button class="mini-btn" data-action="add" data-path="${esc(path)}">+ add row</button></div>`;
  if (!arr.length) return head + `<div class="note">No entries. The count field will be written as zero. Use “add row” to create one.</div>`;
  const table = `<div class="table-wrap"><table class="arr"><thead><tr><th>#</th>${cols.map((c) => `<th title="${esc(descFor(path + '[].' + c) || c)}">${esc(labelize(c))}</th>`).join('')}<th></th></tr></thead><tbody>${arr.map((row, i) => `
    <tr><td class="idx">${i}</td>${cols.map((c) => {
      const p = `${path}[${i}].${c}`;
      const val = row ? row[c] : '';
      if (val && typeof val === 'object') return `<td><span class="hint" title="${esc(JSON.stringify(val))}">[…preserved]</span></td>`;
      return `<td>${inputFor(p, val)}</td>`;
    }).join('')}<td class="del"><button class="row-del" data-action="remove" data-path="${esc(path)}" data-index="${i}" title="Remove row">×</button></td></tr>`).join('')}</tbody></table></div>`;
  return head + table;
}

function renderForm() {
  const fields = S.fields;
  $('#inspectEmpty').style.display = 'none';
  const parts = [];
  const primitiveKeys = [];
  for (const [k, v] of Object.entries(fields)) {
    if (k.startsWith('_')) continue;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const d = descFor(k);
      const arrParts = [];
      const scalarEntries = {};
      let hasScalar = false;
      for (const [kk, vv] of Object.entries(v)) {
        if (Array.isArray(vv) && (vv.length === 0 || (vv[0] && typeof vv[0] === 'object'))) { arrParts.push([kk, vv]); }
        else { scalarEntries[kk] = vv; hasScalar = true; }
      }
      parts.push(`<section class="section">
        <div class="section-head"><div class="section-title">${esc(labelize(k))}</div></div>
        ${d ? `<div class="section-desc">${esc(d)}</div>` : ''}
        ${hasScalar ? renderPrimitiveGrid(k, scalarEntries) : ''}
        ${arrParts.map(([kk, vv]) => renderArray(`${k}.${kk}`, vv)).join('')}
      </section>`);
    } else if (Array.isArray(v) && (v.length === 0 || (v[0] && typeof v[0] === 'object'))) {
      parts.push(`<section class="section">${renderArray(k, v)}</section>`);
    } else {
      primitiveKeys.push([k, v]);
    }
  }
  if (primitiveKeys.length) {
    parts.unshift(`<section class="section"><div class="section-head"><div class="section-title">CONTAINER</div></div>${renderPrimitiveGrid('', Object.fromEntries(primitiveKeys))}</section>`);
  }
  $('#fieldsForm').innerHTML = parts.join('') || `<div class="empty">The codec exposed no editable fields.</div>`;
}

/* ---------- hex view ---------- */

function renderHex() {
  const b = S.bytes;
  const rows = [];
  for (let off = 0; off < b.length; off += 16) {
    const hexParts = [];
    let ascii = '';
    for (let i = 0; i < 16; i++) {
      const idx = off + i;
      if (idx >= b.length) { hexParts.push('  '); continue; }
      const v = b[idx];
      const changed = S.diff.has(idx);
      const cls = 'hex-byte' + (changed ? ' changed' : (v === 0 ? ' zero' : ''));
      hexParts.push(`<span class="${cls}" data-off="${idx}">${v.toString(16).padStart(2, '0')}</span>`);
      const ch = v >= 32 && v <= 126 ? String.fromCharCode(v) : '.';
      ascii += changed ? `<span class="changed">${esc(ch)}</span>` : esc(ch);
    }
    rows.push(`<div class="hex-row"><span class="hex-off">${off.toString(16).padStart(8, '0')}</span><span class="hex-bytes">${hexParts.join(' ')}</span><span class="hex-ascii">${ascii}</span></div>`);
  }
  $('#hexView').innerHTML = rows.join('');
}

function updateByteStats() {
  const n = S.bytes.length;
  const changed = S.diff.size;
  $('#byteStats').textContent = `${fmt(n)} bytes · ${changed ? fmt(changed) + ' changed' : 'unchanged'}`;
}

/* ---------- oracle dock ---------- */

function setOracleBusy(label) {
  const badge = $('#oracleBadge');
  badge.className = 'oracle-badge busy';
  badge.textContent = label;
}
function setOracleBadge(ok, text) {
  const badge = $('#oracleBadge');
  badge.className = 'oracle-badge ' + (ok ? 'ok' : 'bad');
  badge.textContent = text;
}
function renderOracle({ valid, error, oracle, pending = false }) {
  if (pending) {
    setOracleBusy('REBUILDING…');
    $('#oracleMain').innerHTML = `<span class="what">Rebuilding the file and handing it to the original app…</span>`;
    return;
  }
  const raw = $('#oracleRaw');
  raw.textContent = oracle ? JSON.stringify(oracle, null, 2) : (error || '');
  if (valid && oracle) {
    setOracleBadge(true, 'ORIGINAL APP ACCEPTS');
    const m = oracle.meta || {};
    const stats = [];
    const add = (k, v) => { if (v !== undefined && v !== null) stats.push(`<span class="ostat">${esc(k)}<b>${esc(Array.isArray(v) ? (v.length ? v.join(', ') : 'none') : v)}</b></span>`); };
    if (m.name) {
      $('#oracleMain').innerHTML = `<span class="who">${esc(m.name)}</span><span class="what">the ${esc(m.class || 'unknown')}</span>`;
      add('level', m.level); add('gold', fmt(m.gold ?? 0)); add('alignment', m.alignment); add('difficulty', m.difficulty);
      add('items', Array.isArray(oracle.inventory) ? oracle.inventory.length : undefined);
      add('quests', Array.isArray(oracle.quests) ? oracle.quests.length : undefined);
      add('skills', Array.isArray(oracle.skills) ? oracle.skills.length : undefined);
      add('flags', Array.isArray(oracle.flags) ? oracle.flags : undefined);
      if (oracle.map) add('map', `${oracle.map.width}×${oracle.map.height}`);
      $('#oracleMain').innerHTML += `<div class="oracle-stats">${stats.join('')}</div>`;
    } else {
      const prim = Object.entries(oracle).filter(([, v]) => typeof v !== 'object').slice(0, 8);
      $('#oracleMain').innerHTML = `<span class="what">The original app accepted the rebuilt file.</span><div class="oracle-stats">${prim.map(([k, v]) => `<span class="ostat">${esc(labelize(k))}<b>${esc(v)}</b></span>`).join('')}</div>`;
    }
  } else {
    setOracleBadge(false, 'REJECTED');
    $('#oracleMain').innerHTML = `<span class="err">${esc(error || 'The original app rejected the rebuilt file.')}</span>`;
  }
}

/* ---------- rebuild loop ---------- */

function scheduleBuild(delay = 180) {
  clearTimeout(S.timer);
  const seq = ++S.buildSeq;
  if (!S.busy) { S.busy = true; }
  S.timer = setTimeout(() => buildNow(seq), delay);
}

async function buildNow(seq) {
  const rel = S.rel;
  if (!S.fields) return;
  renderOracle({ pending: true });
  try {
    const r = await fetch('/api/build', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ rel, fields: S.fields })
    });
    const j = await r.json();
    if (seq !== S.buildSeq || rel !== S.rel) return;
    S.busy = false;
    if (!j.ok) {
      renderOracle({ valid: false, error: j.error || 'build failed' });
      return;
    }
    S.bytes = b64ToBytes(j.bytesBase64);
    S.diff = new Set(j.diffOffsets || []);
    renderHex();
    updateByteStats();
    renderOracle({ valid: j.oracleValid, error: j.oracleError, oracle: j.oracle });
  } catch (e) {
    if (seq !== S.buildSeq) return;
    S.busy = false;
    renderOracle({ valid: false, error: 'request failed: ' + e.message });
  }
}

/* ---------- events ---------- */

function onFieldEdit(e) {
  const el = e.target.closest('[data-path]');
  if (!el || !S.fields) return;
  const path = el.dataset.path;
  const type = el.dataset.type;
  let value;
  if (type === 'bool') value = !!el.checked;
  else if (type === 'number') {
    if (el.value === '' || el.value === '-') return;
    value = Number(el.value);
    if (Number.isNaN(value)) return;
  } else if (type === 'csv') {
    value = el.value.split(',').map((s) => s.trim()).filter((s) => s !== '').map((s) => (/^-?\d+(\.\d+)?$/.test(s) ? Number(s) : s));
  } else value = el.value;
  try { setPath(S.fields, path, value); } catch (err) { console.error(err); return; }
  scheduleBuild();
}

function onClick(e) {
  const fileBtn = e.target.closest('.file-item');
  if (fileBtn) { loadSample(fileBtn.dataset.rel); return; }
  const act = e.target.closest('[data-action]');
  if (act && S.fields) {
    const path = act.dataset.path;
    let arr;
    try { arr = getPath(S.fields, path); } catch { return; }
    if (!Array.isArray(arr)) return;
    if (act.dataset.action === 'add') {
      const baseArr = getPath(S.baseFields, path);
      const template = (baseArr && baseArr[0] && typeof baseArr[0] === 'object') ? clone(baseArr[0]) : (emptyRowFor(path) || {});
      arr.push(template);
      renderForm();
      scheduleBuild(20);
    } else if (act.dataset.action === 'remove') {
      const i = Number(act.dataset.index);
      arr.splice(i, 1);
      renderForm();
      scheduleBuild(20);
    }
    return;
  }
  if (e.target.closest('#resetBtn')) {
    if (!S.baseFields) return;
    S.fields = clone(S.baseFields);
    renderForm();
    scheduleBuild(20);
    return;
  }
  if (e.target.closest('#downloadBtn')) {
    if (!S.bytes) return;
    const blob = new Blob([S.bytes], { type: 'application/octet-stream' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'reliquary-' + (S.rel || 'file').split('/').pop().replace(/\.[^.]+$/, '') + '-edited.cind';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }
}

$('#fieldsForm').addEventListener('input', onFieldEdit);
$('#fieldsForm').addEventListener('change', (e) => { if (e.target.matches('input[type=checkbox], select')) onFieldEdit(e); });
document.addEventListener('click', onClick);
boot().catch((e) => {
  $('#inspectEmpty').textContent = 'Reliquary failed to start: ' + e.message;
  setOracleBadge(false, 'OFFLINE');
  $('#oracleMain').innerHTML = `<span class="err">${esc(e.message)}</span>`;
});
