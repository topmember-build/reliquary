/* Reliquary inspector client. Plain JS, no build step. */
const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clone = (x) => JSON.parse(JSON.stringify(x));

const S = {
  meta: null,
  rel: null,
  loadedRel: null,
  sample: null,
  fields: null,
  baseFields: null,
  baseBytes: null,
  bytes: null,
  diff: new Set(),
  changedBytes: 0,
  desc: new Map(),
  schemaByPath: new Map(),
  timer: null,
  buildSeq: 0,
  builtSeq: 0,
  building: false,
  schemaFields: [],
  readOnly: new Set()
};
let fieldSeq = 0;
const nextFieldId = () => `fld-${++fieldSeq}`;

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
function normPath(p) { return String(p).replace(/\[\d+\]/g, '[]').replace(/\[\]$/, ''); }
function descFor(path) {
  const p = normPath(path);
  return S.desc.get(p) || S.desc.get(p.replace(/\[\]$/, '')) || '';
}
function schemaFor(path) {
  const p = normPath(path);
  return S.schemaByPath.get(p) || S.schemaByPath.get(p.replace(/\[\]$/, '')) || null;
}
function isReadOnly(path) { return S.readOnly.has(normPath(path)); }
function isEditableLong(value, path) {
  if (typeof value !== 'string' || value.length <= 120) return false;
  const field = schemaFor(path);
  return !!(field && field.editable !== false);
}
function isBlob(value, path) { return typeof value === 'string' && value.length > 120 && !isEditableLong(value, path); }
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
function indexSchema(fields) {
  S.schemaFields = fields || [];
  S.schemaByPath = new Map();
  S.desc = new Map();
  S.readOnly = new Set();
  for (const f of S.schemaFields) {
    if (!f || !f.path) continue;
    const p = normPath(f.path);
    S.schemaByPath.set(p, f);
    S.desc.set(p, f.description || '');
    if (f.editable === false) S.readOnly.add(p);
  }
}

async function boot() {
  const meta = await (await fetch('/api/state')).json();
  S.meta = meta;
  indexSchema(meta.codecSchema?.fields || meta.format?.fields || []);
  document.title = `Reliquary · ${meta.label} case`;
  $('#topCase').textContent = `CASE 001 · ${meta.label.toUpperCase()}`;
  $('#heroCase').textContent = meta.label.toUpperCase();
  $('#oracleLabel').textContent = meta.oracle || 'original app';
  $('#formatTitle').textContent = `${meta.format?.format_name || 'recovered format'} · ${S.schemaFields.length} fields`;
  const livePill = $('#livePill');
  if (livePill) {
    if (!meta.verification) {
      livePill.className = 'live-pill stale';
      livePill.innerHTML = '<i></i> UNVERIFIED';
      livePill.title = 'verification.json is missing; run verify';
    } else if (meta.verificationMatchesCodec === false) {
      livePill.className = 'live-pill stale';
      livePill.innerHTML = '<i></i> VERIFY STALE';
      livePill.title = 'verification.json was made for a different codec hash; rerun verify';
    } else if (meta.verification.ok === false) {
      livePill.className = 'live-pill bad';
      livePill.innerHTML = '<i></i> FAILED';
      livePill.title = 'The last verification failed';
    } else {
      livePill.className = 'live-pill';
      livePill.innerHTML = '<i></i> DECODED';
      livePill.title = 'verification.json matches the current codec and passed';
    }
  }
  const hash = (meta.codecSha256 || meta.verification?.codecSha256 || '').slice(0, 8) || '········';
  const snap = $('#codecHash');
  snap.textContent = hash;
  snap.title = meta.verificationMatchesCodec === false || !meta.verification
    ? 'verification.json is missing or for a different codec; rerun verify'
    : 'sha256 of the recovered codec (first 8 hex characters)';
  renderHero(meta);
  renderFileList(meta);
  const first = (meta.files && meta.files[0]?.rel) || 'train/000.cind';
  await loadSample(first);
}

function renderHero(meta) {
  const v = meta.verification || {};
  const c = meta.corpus || {};
  const trainGood = (v.train?.total ?? 0) > 0 && v.train?.passed === v.train?.total;
  const heldGood = (v.heldout?.total ?? 0) > 0 && v.heldout?.passed === v.heldout?.total;
  const chips = [
    `<span class="chip"><b>${esc(meta.format?.format_name || '—')}</b> recovered</span>`,
    `<span class="chip${trainGood ? ' good' : ''}"><b>${v.train?.passed ?? '—'}/${v.train?.total ?? '—'}</b> round-trip</span>`,
    `<span class="chip${heldGood ? ' good' : ''}"><b>${v.heldout?.passed ?? '—'}/${v.heldout?.total ?? '—'}</b> held out</span>`,
    `<span class="chip"><b>${fmt(c.trainFiles || 0)}</b> corpus files</span>`,
    `<span class="chip"><b>~${(Number(c.estTokens || 0) / 1e6).toFixed(2)}M</b> tokens / scout</span>`
  ];
  $('#heroChips').innerHTML = chips.join('');
  const scoutCount = meta.scouts?.scouts?.length ?? 0;
  $('#heroSub').textContent = `${fmt(c.trainFiles || 0)} files in one request per scout.${scoutCount ? ` ${scoutCount} scouts.` : ''} No source, no docs. Now edit a file the original app has never seen.`;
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
        return `<button class="${cls}" data-rel="${esc(f.rel)}" title="${esc(f.rel)} · ${esc(f.bytes)} bytes"><span class="fname">${esc(name)}</span><span class="fsize">${f.bytes >= 1024 ? (f.bytes / 1024).toFixed(1) + 'k' : f.bytes + 'b'}</span></button>`;
      }).join('')}
    </div>`).join('');
}

function clearCurrent() {
  S.sample = null;
  S.loadedRel = null;
  S.fields = null;
  S.baseFields = null;
  S.baseBytes = null;
  S.bytes = null;
  S.diff = new Set();
  S.changedBytes = 0;
  S.building = false;
  clearTimeout(S.timer);
}

async function loadSample(rel) {
  S.rel = rel;
  S.buildSeq++;
  S.builtSeq = S.buildSeq;
  clearCurrent();
  for (const b of document.querySelectorAll('.file-item')) b.classList.toggle('active', b.dataset.rel === rel);
  $('#byteTitle').textContent = rel;
  $('#fieldsForm').innerHTML = '';
  $('#hexView').innerHTML = '';
  $('#byteStats').textContent = '';
  $('#oracleRaw').textContent = '';
  $('#inspectEmpty').style.display = '';
  $('#inspectEmpty').textContent = 'Reading bytes and parsing fields…';
  setOracleBusy('LOADING');
  try {
    const r = await fetch('/api/sample?rel=' + encodeURIComponent(rel));
    const j = await r.json();
    if (S.rel !== rel) return;
    if (!r.ok || j.error) throw new Error(j.error || 'sample failed');
    S.sample = j;
    S.loadedRel = rel;
    const sampleName = (j.rel || rel).split('/').pop();
    const dlExt = (sampleName.match(/\.[^.]+$/) || ['.bin'])[0];
    const dlBtn = $('#downloadBtn');
    if (dlBtn) dlBtn.textContent = `Download ${dlExt}`;
    S.fields = clone(j.fields);
    S.baseFields = clone(j.fields);
    S.baseBytes = b64ToBytes(j.bytesBase64);
    S.bytes = S.baseBytes;
    S.diff = new Set();
    S.changedBytes = 0;
    S.builtSeq = S.buildSeq;
    if (j.schema?.fields?.length) indexSchema(j.schema.fields);
    renderForm();
    renderHex();
    updateByteStats();
    renderOracle({ valid: j.oracleValid, error: j.oracleError, oracle: j.oracle });
  } catch (e) {
    if (S.rel !== rel) return;
    clearCurrent();
    $('#fieldsForm').innerHTML = '';
    $('#hexView').innerHTML = '';
    $('#byteStats').textContent = '';
    $('#inspectEmpty').style.display = '';
    $('#inspectEmpty').textContent = 'Could not load sample: ' + e.message;
    renderOracle({ valid: false, kind: 'load', error: e.message });
  }
}

/* ---------- form rendering ---------- */

function inputFor(path, value, opts = {}) {
  const cls = opts.cls || 'cell-input';
  const d = humanDesc(path);
  const idAttr = opts.id ? ` id="${esc(opts.id)}"` : '';
  const ariaAttr = opts.ariaLabel ? ` aria-label="${esc(opts.ariaLabel)}"` : '';
  if (isReadOnly(path)) {
    const shown = typeof value === 'boolean' ? String(value) : String(value ?? '');
    const title = descFor(path) || shown;
    return `<span class="ro-value" title="${esc(title)}">${esc(shown)}</span>`;
  }
  if (typeof value === 'boolean') {
    return `<input type="checkbox"${idAttr} class="${opts.checkCls || ''}" data-path="${esc(path)}" data-type="bool" ${value ? 'checked' : ''}${ariaAttr}>`;
  }
  if (typeof value === 'number') {
    return `<input type="number" step="any"${idAttr} class="${cls}" data-path="${esc(path)}" data-type="number" value="${esc(value)}"${ariaAttr}${opts.id ? d : ''}>`;
  }
  const s = value == null ? '' : String(value);
  if (s.length > 120 && isEditableLong(s, path)) {
    return `<textarea${idAttr} class="${cls} blob-input" data-path="${esc(path)}" data-type="string" rows="3" spellcheck="false"${ariaAttr}>${esc(s)}</textarea>`;
  }
  return `<input type="text"${idAttr} class="${cls}" data-path="${esc(path)}" data-type="string" value="${esc(s)}" spellcheck="false"${ariaAttr}${opts.id ? d : ''}>`;
}

function renderPrimitiveGrid(basePath, obj) {
  const entries = Object.entries(obj).filter(([k]) => !k.startsWith('_'));
  if (!entries.length) return '';
  return `<div class="field-grid">${entries.map(([k, v]) => {
    const path = basePath ? `${basePath}.${k}` : k;
    const d = humanDesc(path);
    const desc = descFor(path);
    if (v === null || v === undefined) {
      return `<div class="field"><label>${esc(labelize(k))}</label><div class="absent"${d}>absent in this file</div></div>`;
    }
    if (isBlob(v, path)) return `<div class="field wide"><label${d}>${esc(labelize(k))}</label><div class="blob-field">opaque blob · ${fmt(v.length)} chars · preserved on save</div></div>`;
    if (Array.isArray(v)) {
      if (v.length === 0) return `<div class="field wide" data-arrpath="${esc(path)}">${renderArray(path, v)}</div>`;
      if (typeof v[0] === 'object' && v[0] !== null) return `<div class="field wide">${renderArray(path, v)}</div>`;
      if (v.length <= 32 && v.every((x) => typeof x !== 'object')) {
        const joined = v.join(', ');
        const id = nextFieldId();
        return `<div class="field wide"><label for="${id}"${d}>${esc(labelize(k))}</label><input type="text" id="${id}" data-path="${esc(path)}" data-type="csv" value="${esc(joined)}"><div class="hint">comma-separated values</div></div>`;
      }
      return `<div class="field wide"><label>${esc(labelize(k))}</label><div class="blob-field">${fmt(v.length)} values · preserved on save</div></div>`;
    }
    if (v && typeof v === 'object') {
      return `<div class="field wide"><label${d}>${esc(labelize(k))}</label>${renderPrimitiveGrid(path, v)}</div>`;
    }
    const id = nextFieldId();
    if (typeof v === 'boolean') {
      return `<div class="field bool"><input type="checkbox" id="${id}" data-path="${esc(path)}" data-type="bool" ${v ? 'checked' : ''}><label for="${id}"${d}>${esc(labelize(k))}</label></div>`;
    }
    return `<div class="field"><label for="${id}"${d}>${esc(labelize(k))}</label>${inputFor(path, v, { id })}${desc ? `<div class="hint" title="${esc(desc)}">${esc(desc)}</div>` : ''}</div>`;
  }).join('')}</div>`;
}

function emptyRowFor(path) {
  const prefix = path + '[]';
  const row = {};
  let found = false;
  for (const f of S.schemaFields) {
    const norm = String(f.path || '').replace(/\[\d+\]/g, '[]');
    if (!norm.startsWith(prefix + '.')) continue;
    const rest = norm.slice(prefix.length + 1);
    if (rest.includes('[]') || rest.includes('.')) continue;
    const type = String(f.type || '');
    row[rest] = /bool/i.test(type) ? false : /int|num|u8|u16|u32|u64|float|double/i.test(type) ? 0 : (/base64|string|char|bytes/i.test(type) ? '' : undefined);
    if (row[rest] === undefined) delete row[rest];
    found = true;
  }
  return found && Object.keys(row).length ? row : null;
}

function rowTemplate(path, arr) {
  const baseArr = getPath(S.baseFields, path);
  if (Array.isArray(baseArr) && baseArr[0] && typeof baseArr[0] === 'object' && !Array.isArray(baseArr[0])) return clone(baseArr[0]);
  if (Array.isArray(arr) && arr[0] && typeof arr[0] === 'object' && !Array.isArray(arr[0])) return clone(arr[0]);
  return emptyRowFor(path);
}

function renderArray(path, arr) {
  const d = descFor(path);
  const cols = [];
  for (const row of arr) {
    if (row && typeof row === 'object' && !Array.isArray(row)) {
      for (const k of Object.keys(row)) if (!cols.includes(k) && !k.startsWith('_') && !isBlob(row[k], `${path}[].${k}`)) cols.push(k);
    }
  }
  const isObjArr = arr.length === 0 || (arr[0] && typeof arr[0] === 'object' && !Array.isArray(arr[0]));
  if (!isObjArr) return '';
  const canAdd = !!rowTemplate(path, arr);
  const head = `<div class="array-head"><div class="array-title"${d ? ` title="${esc(d)}"` : ''}>${esc(labelize(path.split('.').pop()))}<span>${arr.length} ${arr.length === 1 ? 'entry' : 'entries'}</span></div><button class="mini-btn" data-action="add" data-path="${esc(path)}"${canAdd ? '' : ' disabled'}>+ add row</button></div>`;
  if (!arr.length) return head + `<div class="note">No entries. The count field will be written as zero.${canAdd ? ' Use “add row” to create one.' : ''}</div>`;
  const table = `<div class="table-wrap"><table class="arr"><thead><tr><th>#</th>${cols.map((c) => `<th title="${esc(descFor(path + '[].' + c) || c)}">${esc(labelize(c))}</th>`).join('')}<th></th></tr></thead><tbody>${arr.map((row, i) => `
    <tr><td class="idx">${i}</td>${cols.map((c) => {
      const p = `${path}[${i}].${c}`;
      const val = row ? row[c] : '';
      if (val && typeof val === 'object') return `<td><span class="hint" title="${esc(JSON.stringify(val))}">[…preserved]</span></td>`;
      return `<td>${inputFor(p, val, { ariaLabel: labelize(c) })}</td>`;
    }).join('')}<td class="del"><button class="row-del" data-action="remove" data-path="${esc(path)}" data-index="${i}" title="Remove row" aria-label="Remove row ${i}">×</button></td></tr>`).join('')}</tbody></table></div>`;
  return head + table;
}

function captureFocus() {
  const el = document.activeElement;
  if (!el || !$('#fieldsForm').contains(el) || !el.dataset) return null;
  return {
    path: el.dataset.path || null,
    action: el.dataset.action || null,
    index: el.dataset.index ?? null,
    start: typeof el.selectionStart === 'number' ? el.selectionStart : null,
    end: typeof el.selectionEnd === 'number' ? el.selectionEnd : null
  };
}

function restoreFocus(f) {
  if (!f) return;
  const nodes = Array.from($('#fieldsForm').querySelectorAll('[data-path]'));
  const match = nodes.find((n) => (n.dataset.path || null) === f.path && (n.dataset.action || null) === f.action && String(n.dataset.index ?? '') === String(f.index ?? ''));
  if (!match) return;
  match.focus({ preventScroll: true });
  if (f.start !== null && typeof match.setSelectionRange === 'function') {
    try { match.setSelectionRange(f.start, f.end ?? f.start); } catch {}
  }
}

function renderForm() {
  const fields = S.fields;
  if (!fields) { $('#fieldsForm').innerHTML = ''; return; }
  const prevFocus = captureFocus();
  fieldSeq = 0;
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
        if (!kk.startsWith('_') && Array.isArray(vv) && (vv.length === 0 || (vv[0] && typeof vv[0] === 'object'))) { arrParts.push([kk, vv]); }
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
  restoreFocus(prevFocus);
}

/* ---------- hex view ---------- */

function renderHex() {
  if (!S.bytes) { $('#hexView').innerHTML = ''; return; }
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
      hexParts.push(`<span class="${cls}" data-off="${idx}"${changed ? ' title="changed byte"' : ''}>${v.toString(16).padStart(2, '0')}</span>`);
      const ch = v >= 32 && v <= 126 ? String.fromCharCode(v) : '.';
      ascii += changed ? `<span class="changed">${esc(ch)}</span>` : esc(ch);
    }
    rows.push(`<div class="hex-row"><span class="hex-off">${off.toString(16).padStart(8, '0')}</span><span class="hex-bytes">${hexParts.join(' ')}</span><span class="hex-ascii">${ascii}</span></div>`);
  }
  $('#hexView').innerHTML = rows.join('');
}

function updateByteStats() {
  if (!S.bytes) { $('#byteStats').textContent = 'no current build'; return; }
  const n = S.bytes.length;
  const changed = S.changedBytes;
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
function renderOracle({ valid, error, oracle, oracleReadoutError = null, pending = false, kind = 'oracle' }) {
  if (pending) {
    setOracleBusy('REBUILDING…');
    $('#oracleRaw').textContent = '';
    $('#oracleMain').innerHTML = `<span class="what">Rebuilding the file and handing it to the original app…</span>`;
    return;
  }
  const raw = $('#oracleRaw');
  raw.textContent = oracle ? JSON.stringify(oracle, null, 2) : (error || oracleReadoutError || '');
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
  } else if (valid) {
    setOracleBadge(true, 'ACCEPTED · NO READOUT');
    $('#oracleMain').innerHTML = `<span class="what">The original app accepted the rebuilt file, but its readout was unavailable${oracleReadoutError ? `: ${esc(oracleReadoutError)}` : '.'}</span>`;
  } else {
    const label = kind === 'build' ? 'BUILD FAILED' : kind === 'load' ? 'LOAD FAILED' : 'REJECTED';
    setOracleBadge(false, label);
    $('#oracleMain').innerHTML = `<span class="err">${esc(error || oracleReadoutError || 'The original app rejected the rebuilt file.')}</span>`;
  }
}

/* ---------- rebuild loop ---------- */

function scheduleBuild(delay = 180) {
  clearTimeout(S.timer);
  const seq = ++S.buildSeq;
  S.building = true;
  S.timer = setTimeout(() => buildNow(seq), delay);
}

async function buildNow(seq) {
  const rel = S.rel;
  if (!S.fields || !S.loadedRel || S.loadedRel !== rel) return;
  S.building = true;
  renderOracle({ pending: true });
  try {
    const r = await fetch('/api/build', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ rel, fields: S.fields })
    });
    const j = await r.json();
    if (seq !== S.buildSeq || rel !== S.rel) return;
    if (!j.ok) {
      S.building = false;
      S.bytes = null;
      S.diff = new Set();
      S.changedBytes = 0;
      $('#hexView').innerHTML = '';
      updateByteStats();
      renderOracle({ valid: false, kind: 'build', error: j.error || 'build failed' });
      return;
    }
    S.building = false;
    S.builtSeq = seq;
    S.bytes = b64ToBytes(j.bytesBase64);
    S.diff = new Set(j.diffOffsets || []);
    S.changedBytes = Number.isFinite(j.changedBytes) ? j.changedBytes : S.diff.size;
    renderHex();
    updateByteStats();
    renderOracle({ valid: j.oracleValid, error: j.oracleError, oracle: j.oracle, oracleReadoutError: j.oracleReadoutError });
  } catch (e) {
    if (seq !== S.buildSeq || rel !== S.rel) return;
    S.building = false;
    S.bytes = null;
    S.diff = new Set();
    S.changedBytes = 0;
    $('#hexView').innerHTML = '';
    updateByteStats();
    renderOracle({ valid: false, kind: 'build', error: 'request failed: ' + e.message });
  }
}

/* ---------- events ---------- */

function arrayScalarIsNumeric(path) {
  const field = schemaFor(path);
  const type = String(field?.type || '').toLowerCase();
  return /^(u8|u16|u32|u64|i8|i16|i32|int|integer|number|float|double|f32|f64)$/.test(type);
}

function onFieldEdit(e) {
  const el = e.target.closest('[data-path]');
  if (!el || !S.fields) return;
  const path = el.dataset.path;
  const type = el.dataset.type;
  let value;
  if (type === 'bool') value = !!el.checked;
  else if (type === 'number') {
    const raw = el.value.trim();
    if (raw === '' || raw === '-' || !Number.isFinite(Number(raw))) {
      el.classList.add('field-invalid');
      el.setAttribute('aria-invalid', 'true');
      return;
    }
    el.classList.remove('field-invalid');
    el.removeAttribute('aria-invalid');
    value = Number(raw);
  } else if (type === 'csv') {
    const numeric = arrayScalarIsNumeric(path);
    value = el.value.split(',').map((s) => s.trim()).filter((s) => s !== '').map((s) => (numeric && /^-?\d+(\.\d+)?$/.test(s) ? Number(s) : s));
  } else value = el.value;
  try { setPath(S.fields, path, value); } catch (err) { console.error(err); return; }
  scheduleBuild();
}

function restoreInvalidOnBlur(e) {
  const el = e.target;
  if (!el || !el.matches || !el.matches('input[data-type="number"]')) return;
  if (!el.classList.contains('field-invalid')) return;
  el.classList.remove('field-invalid');
  el.removeAttribute('aria-invalid');
  if (!S.fields) return;
  try {
    const cur = getPath(S.fields, el.dataset.path);
    if (cur !== undefined) el.value = cur;
  } catch {}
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
      const template = rowTemplate(path, arr);
      if (!template) return;
      arr.push(template);
      renderForm();
      scheduleBuild(20);
    } else if (act.dataset.action === 'remove') {
      const i = Number(act.dataset.index);
      if (!Number.isInteger(i) || i < 0 || i >= arr.length) return;
      arr.splice(i, 1);
      renderForm();
      scheduleBuild(20);
    }
    return;
  }
  if (e.target.closest('#resetBtn')) {
    if (!S.baseFields || S.loadedRel !== S.rel) return;
    S.fields = clone(S.baseFields);
    renderForm();
    scheduleBuild(20);
    return;
  }
  if (e.target.closest('#downloadBtn')) {
    if (!S.bytes || !S.sample || S.loadedRel !== S.rel || S.building || S.builtSeq !== S.buildSeq) return;
    const blob = new Blob([S.bytes], { type: 'application/octet-stream' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    const rel = S.sample.rel || S.rel || 'file';
    const name = rel.split('/').pop();
    const ext = (name.match(/\.[^.]+$/) || ['.bin'])[0];
    const base = name.slice(0, name.length - ext.length) || name;
    a.download = 'reliquary-' + base + '-edited' + ext;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }
}

$('#fieldsForm').addEventListener('input', onFieldEdit);
$('#fieldsForm').addEventListener('focusout', restoreInvalidOnBlur);
document.addEventListener('click', onClick);
boot().catch((e) => {
  $('#inspectEmpty').textContent = 'Reliquary failed to start: ' + e.message;
  setOracleBadge(false, 'OFFLINE');
  $('#oracleMain').innerHTML = `<span class="err">${esc(e.message)}</span>`;
});
