/* Funkwerk Montage-Recorder V4 – Reiter „Aus CAD erstellen“
   STEP-Baugruppe + Stückliste → Montagereihenfolge (Demontage-Analyse) → Recorder-Anleitung mit Bildern.
   Läuft komplett im Browser; schwere Berechnung im Web Worker (cad/worker.js). */
import * as THREE from '../lib/three.module.min.js';
import { OrbitControls } from '../lib/OrbitControls.js';
import { parseSchematic, endLabel, shortBmk, colorName } from './elec.js';

const CAD_BASE = new URL('../cad/', import.meta.url).href;
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const rid = () => Math.random().toString(36).slice(2, 9);

const ACCENT = '#e8590c';   // neue Teile im Schritt
const ARROW = '#1971c2';    // Montagepfeil (blau, gut unterscheidbar von Orange und Grau)
let API = null;             // vom Recorder übergeben: toast, busy, createFromCad, projectForm
let ROOT = null;

// ======================= Zustand (bleibt beim Wechsel der Reiter erhalten) =======================
const S = {
  detail: 'auto',
  stepFile: null, bomFile: null, analyzed: false,
  parts: [], bom: null, match: {}, contacts: new Map(), boxVol: [],
  steps: [], sel: 0, warnings: [],
  meta: { title: '', art: '', upAxis: 'z', explode: true, ghost: false },
};

// ======================= Hilfen =======================
const norm = (s) => String(s ?? '').toLowerCase().replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss').replace(/[^a-z0-9]+/g, ' ').trim();
const digits = (s) => String(s ?? '').replace(/\D+/g, '');
const cleanName = (n) => { const segs = String(n).split('_').map(s => s.trim()).filter(Boolean); return segs.length ? segs[0] : String(n); };
const RX_FAST = /schraube|mutter|scheibe|schelle|niet|stift|clip|klammer|bolzen|sicherungsring|kabelbinder/i;
const RX_ELASTIC = /schlauch|dichtung|manschette|gummi|tuelle|tülle|o-ring|oring|schaum/i;
const toast = (m, label, run) => API?.toast ? API.toast(m, label ? { label, run } : undefined) : console.log(m);

// ======================= Stückliste lesen (xlsx ohne Bibliothek) =======================
async function inflateRaw(u8) {
  const ds = new DecompressionStream('deflate-raw');
  return new Uint8Array(await new Response(new Blob([u8]).stream().pipeThrough(ds)).arrayBuffer());
}
async function unzip(buf) {
  const u8 = new Uint8Array(buf), dv = new DataView(buf);
  let eocd = -1;
  for (let i = u8.length - 22; i >= Math.max(0, u8.length - 70000); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('Die Excel-Datei ist beschädigt oder kein .xlsx.');
  const n = dv.getUint16(eocd + 10, true); let p = dv.getUint32(eocd + 16, true);
  const files = {}; const td = new TextDecoder();
  for (let k = 0; k < n; k++) {
    const method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true);
    const nlen = dv.getUint16(p + 28, true), elen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true), off = dv.getUint32(p + 42, true);
    files[td.decode(u8.subarray(p + 46, p + 46 + nlen))] = { method, csize, off };
    p += 46 + nlen + elen + clen;
  }
  return {
    names: Object.keys(files),
    async text(name) {
      const f = files[name]; if (!f) return null;
      const start = f.off + 30 + dv.getUint16(f.off + 26, true) + dv.getUint16(f.off + 28, true);
      const data = u8.subarray(start, start + f.csize);
      return td.decode(f.method === 0 ? data : await inflateRaw(data));
    }
  };
}
const tags = (el, n) => el.getElementsByTagNameNS('*', n);   // auch bei Vorsilben wie <x:row>
async function readXlsx(buf) {
  const z = await unzip(buf);
  const parse = (t) => new DOMParser().parseFromString(t, 'application/xml');
  let sheetPath = 'xl/worksheets/sheet1.xml';
  try {
    const wb = parse(await z.text('xl/workbook.xml'));
    const first = tags(wb, 'sheet')[0];
    const ridAttr = first && (first.getAttribute('r:id') || first.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id'));
    const rels = parse(await z.text('xl/_rels/workbook.xml.rels'));
    for (const r of tags(rels, 'Relationship')) if (r.getAttribute('Id') === ridAttr) {
      const t = r.getAttribute('Target'); sheetPath = t.startsWith('/') ? t.slice(1) : 'xl/' + t.replace(/^\.\//, '');
    }
  } catch (e) { /* Standardpfad */ }
  if (!z.names.includes(sheetPath)) sheetPath = z.names.filter(n => /^xl\/worksheets\/sheet\d+\.xml$/.test(n)).sort()[0];
  const shared = [];
  const sst = await z.text('xl/sharedStrings.xml');
  if (sst) for (const si of tags(parse(sst), 'si')) shared.push([...tags(si, 't')].map(t => t.textContent).join(''));
  const doc = parse(await z.text(sheetPath));
  const rows = [];
  const colIdx = (ref) => { let c = 0; for (const ch of ref.replace(/\d+/g, '')) c = c * 26 + (ch.charCodeAt(0) - 64); return c - 1; };
  for (const r of tags(doc, 'row')) {
    const ri = (+r.getAttribute('r') || rows.length + 1) - 1; const row = [];
    for (const c of tags(r, 'c')) {
      const t = c.getAttribute('t'); const v = tags(c, 'v')[0];
      let val = '';
      if (t === 's') val = shared[+v?.textContent] ?? '';
      else if (t === 'inlineStr') val = [...tags(c, 't')].map(x => x.textContent).join('');
      else val = v ? v.textContent : '';
      row[colIdx(c.getAttribute('r') || 'A')] = val;
    }
    rows[ri] = row;
  }
  return rows.map(r => r || []);
}
function readCsv(text) {
  const first = text.split(/\r?\n/)[0] || '';
  const d = [';', '\t', ','].sort((a, b) => first.split(b).length - first.split(a).length)[0];
  const rows = []; let row = [], cur = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch; }
    else if (ch === '"') q = true;
    else if (ch === d) { row.push(cur); cur = ''; }
    else if (ch === '\n') { row.push(cur.replace(/\r$/, '')); rows.push(row); row = []; cur = ''; }
    else cur += ch;
  }
  if (cur || row.length) { row.push(cur); rows.push(row); }
  return rows;
}
// Excel/ODS/CSV über SheetJS (kann .xlsx, .xlsm, .xls, .ods) – alle Tabellenblätter; Rückfall: eigener Leser
async function loadXLSX() {
  if (window.XLSX) return true;
  try { await new Promise((res, rej) => { const sc = document.createElement('script'); sc.src = 'lib/xlsx.full.min.js'; sc.onload = res; sc.onerror = rej; document.head.appendChild(sc); }); return !!window.XLSX; }
  catch (e) { return false; }
}
async function readBomFile(file) {
  const buf = await file.arrayBuffer(), isText = /\.(csv|txt)$/i.test(file.name);
  const sheets = [];
  if (isText) sheets.push({ name: file.name, rows: readCsv(new TextDecoder(isUtf8(buf) ? 'utf-8' : 'windows-1252').decode(buf)) });
  else {
    if (await loadXLSX()) {
      try {
        const wb = XLSX.read(new Uint8Array(buf), { type: 'array', cellDates: false });
        wb.SheetNames.forEach(n => { const ws = wb.Sheets[n]; if (ws) sheets.push({ name: n, rows: XLSX.utils.sheet_to_json(ws, { header: 1, raw: false, defval: '', blankrows: true }) }); });
      } catch (e) { diag('SheetJS: ' + e.message); }
    }
    if (!sheets.length) { try { sheets.push({ name: 'Blatt 1', rows: await readXlsx(buf) }); } catch (e) { throw new Error('Die Stückliste konnte nicht gelesen werden (' + e.message + '). Bitte als .xlsx oder .csv speichern.'); } }
  }
  // Das Blatt mit der besten Kopfzeile und den meisten Positionen nehmen
  let best = null, firstErr = null;
  for (const sh of sheets) {
    try { const b = interpretBom(sh.rows); if (b.rows.length && (!best || b.score > best.score || (b.score === best.score && b.rows.length > best.rows.length))) { best = b; best.sheet = sh.name; } }
    catch (e) { firstErr = firstErr || e; }
  }
  if (best) { diag(`Stückliste: Blatt „${best.sheet}“, ${best.rows.length} Positionen`); delete best.score; delete best.sheet; return best; }
  // Hilfreiche Meldung: was stand in den ersten Zeilen?
  const head = sheets.map(sh => { const r = (sh.rows || []).find(r => (r || []).filter(c => String(c ?? '').trim()).length >= 2) || []; return r.map(c => String(c ?? '').trim()).filter(Boolean).slice(0, 8).join(' | '); }).filter(Boolean)[0];
  throw new Error('In der Stückliste wurde keine Spalte „Benennung“ gefunden.' + (head ? ` Gelesene Überschriften: ${head}` : ' Die Datei scheint leer zu sein.'));
}
function interpretBom(rows) {
  const tests = {
    pos: h => /^pos/.test(h),
    art: h => /(art.*nr|artikel|teilenummer|sachnummer|materialnummer|part ?no|part number)/.test(h) && !/alt/.test(h),
    name: h => /(benennung|bezeichnung)/.test(h),
    desc: h => /(beschreibung|description)/.test(h),
    qty: h => /(menge|anzahl|stk|stueck|qty|quantity)/.test(h),
    torque: h => /(drehmoment|anzugsmoment|moment|torque)/.test(h),
    note: h => /(hinweis|bemerkung|notiz)/.test(h),
  };
  let best = { score: 0, at: -1, cols: {} };
  for (let r = 0; r < Math.min(15, rows.length); r++) {
    const cols = {}; let score = 0;
    (rows[r] || []).forEach((cell, ci) => {
      const h = norm(cell);
      for (const [k, f] of Object.entries(tests)) if (cols[k] === undefined && h && f(h)) { cols[k] = ci; score++; break; }
    });
    if (score > best.score) best = { score, at: r, cols };
  }
  if (best.at < 0 || (best.cols.name === undefined && best.cols.desc === undefined)) throw new Error('In der Stückliste wurde keine Spalte „Benennung“ gefunden.');
  if (best.cols.name === undefined) best.cols.name = best.cols.desc;
  const c = best.cols; const out = [];
  for (let r = best.at + 1; r < rows.length; r++) {
    const row = rows[r] || []; const name = String(row[c.name] ?? '').trim();
    if (!name) continue;
    const q = parseFloat(String(row[c.qty] ?? '1').replace(',', '.'));
    out.push({
      pos: String(row[c.pos] ?? '').trim(), art: String(row[c.art] ?? '').trim(), name,
      qty: isFinite(q) ? q : 1, torque: c.torque !== undefined ? String(row[c.torque] ?? '').trim() : '',
      note: c.note !== undefined ? String(row[c.note] ?? '').trim() : '',
    });
  }
  return { cols: c, rows: out, score: best.score };
}
function isUtf8(buf) { try { new TextDecoder('utf-8', { fatal: true }).decode(buf); return true; } catch { return false; } }

// ======================= Zuordnung STEP ↔ Stückliste =======================
function scoreMatch(stepName, b) {
  const dn = digits(stepName), da = digits(b.art);
  if (da.length >= 6 && dn.includes(da)) return 100;
  const bn = norm(b.name); let best = 0;
  for (const s of String(stepName).split('_')) {
    const sn = norm(s); if (!sn) continue;
    if (sn === bn) best = Math.max(best, 92);
    const A = new Set(sn.split(' ')), B = new Set(bn.split(' '));
    let inter = 0; for (const t of A) if (B.has(t)) inter++;
    best = Math.max(best, Math.round(80 * inter / (A.size + B.size - inter)));
  }
  return best;
}
function autoMatch() {
  S.match = {};
  if (!S.bom) return;
  for (const n of new Set(S.parts.map(p => p.name))) {
    let bi = -1, bs = 0;
    S.bom.rows.forEach((b, i) => { const sc = scoreMatch(n, b); if (sc > bs) { bs = sc; bi = i; } });
    S.match[n] = bs >= 50 ? bi : -1;
  }
}
function bomOf(part) { const i = S.match[part.name]; return (i !== undefined && i >= 0 && S.bom) ? S.bom.rows[i] : null; }
function sharedRow(i) { let n = 0; for (const k in S.match) if (S.match[k] === i) n++; return n > 1; }
function distinctLabel(part) { const i = S.match[part.name]; const b = bomOf(part); return b && sharedRow(i) && norm(part.clean) !== norm(b.name); }
function labelOf(part) { const b = bomOf(part); return b && !distinctLabel(part) ? b.name : part.clean; }
function groupOf(part) { const i = S.match[part.name]; return (i !== undefined && i >= 0) ? 'pos:' + i + (distinctLabel(part) ? ':' + norm(part.clean) : '') : 'name:' + norm(part.clean); }

// ======================= Diagnose =======================
const DIAG = { ev: [], t0: 0 };
function diag(msg) { const t = DIAG.t0 ? ((performance.now() - DIAG.t0) / 1000).toFixed(1) + ' s' : new Date().toLocaleTimeString('de-DE'); DIAG.ev.push(`[${t}] ${msg}`); if (DIAG.ev.length > 60) DIAG.ev.shift(); updateDiag(); }
function gpuInfo() {
  try {
    const gl = renderer?.getContext(); if (!gl) return 'noch nicht gestartet';
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const name = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
    return `${name} · WebGL${renderer.capabilities.isWebGL2 ? '2' : '1'} · max. Textur ${gl.getParameter(gl.MAX_TEXTURE_SIZE)} px${gl.isContextLost() ? ' · KONTEXT VERLOREN' : ''}`;
  } catch (e) { return 'unbekannt (' + e.message + ')'; }
}
function diagText() {
  const f = S.stepFile, L = S.loadInfo || {};
  const sz = modelBox && !modelBox.isEmpty() ? modelBox.getSize(new THREE.Vector3()) : null;
  const ctr = sz ? modelBox.getCenter(new THREE.Vector3()) : null;
  const mem = performance.memory ? ` · JS-Speicher ${(performance.memory.usedJSHeapSize / 1048576).toFixed(0)} von ${(performance.memory.jsHeapSizeLimit / 1048576).toFixed(0)} MB` : '';
  return [
    `Montage-Recorder ${window.APP_VERSION || ''} · ${(navigator.userAgent.match(/Edg\/[\d.]+/) || navigator.userAgent.match(/Chrome\/[\d.]+|Firefox\/[\d.]+|Version\/[\d.]+ Safari/))?.[0] || navigator.userAgent}`,
    `Datei: ${f ? f.name + ' · ' + (f.size / 1048576).toFixed(1) + ' MB' : S.stepName ? S.stepName + ' · ' + ((S.stepSize || 0) / 1048576).toFixed(1) + ' MB (gespeichert)' : '–'} · Detailgrad: ${(DETAILS.find(d => d[0] === (L.detail || S.detail)) || [, '–'])[1]}`,
    `Teile: ${L.parts ?? '–'} · Dreiecke: ${L.tri != null ? L.tri.toLocaleString('de-DE') : '–'} · Teile ohne Dreiecke: ${L.empty ?? '–'}`,
    `Modellgröße: ${sz ? [sz.x, sz.y, sz.z].map(v => Math.round(v).toLocaleString('de-DE')).join(' × ') + ' mm · Mitte ' + [ctr.x, ctr.y, ctr.z].map(v => Math.round(v).toLocaleString('de-DE')).join(' / ') : '–'}`,
    `Schrittbilder: ${DIAG.thumbs || '–'}`,
    `Grafik: ${gpuInfo()}${mem}`,
    '— Ablauf —', ...DIAG.ev
  ].join('\n');
}
function updateDiag() { const el = ROOT && $('#cad-diag-txt', ROOT); if (el) el.textContent = diagText(); }
const diagBlock = (open) => `<details class="cad-diag" id="cad-diag" ${open ? 'open' : ''}><summary>Diagnose (bei Problemen bitte an den Ersteller schicken)</summary>
  <pre id="cad-diag-txt">${esc(diagText())}</pre><button class="btn sm" data-cad="diagcopy">Diagnose kopieren</button></details>`;
window.addEventListener('error', e => { if (ROOT?.isConnected) diag('Fehler: ' + (e.message || e.error)); });
window.addEventListener('unhandledrejection', e => { if (ROOT?.isConnected) diag('Fehler: ' + (e.reason?.message || e.reason)); });

// ======================= Detailgrad =======================
const DETAILS = [['auto', 'Automatisch'], ['fine', 'Fein'], ['normal', 'Normal'], ['coarse', 'Grob']];
const DETAIL_MESH = {   // Feinheit der Dreiecksnetze (relativ zur Baugruppengröße) und Winkel
  fine: { lin: 0.001, ang: 0.2 }, normal: { lin: 0.0025, ang: 0.35 }, coarse: { lin: 0.006, ang: 0.6 } };
const autoDetail = (bytes) => bytes > 25 * 1048576 ? 'normal' : 'fine';   // große Dateien werden zerlegt gelesen – Speicher reicht

// ======================= Worker =======================
let worker = null, workerOk = null, msgId = 0;
const pending = new Map();
function initWorker() {
  if (workerOk !== null) return workerOk;
  try {
    worker = new Worker(CAD_BASE + 'worker.js');
    worker.onmessage = (e) => {
      const m = e.data; const p = pending.get(m.id); if (!p) return;
      if (m.type === 'progress') p.onProgress?.(m.phase, m.value);
      else if (m.type === 'log') diag('Leser: ' + m.line);
      else if (m.type === 'done') { pending.delete(m.id); p.resolve(m.result); }
      else if (m.type === 'error') { pending.delete(m.id); p.reject(new Error(m.message)); }
    };
    worker.onerror = (e) => { for (const [, p] of pending) p.reject(new Error(e.message || 'Fehler im Hintergrundprozess')); pending.clear(); };
    workerOk = true;
  } catch (e) { workerOk = false; }
  return workerOk;
}
function loadScript(src) { return new Promise((res, rej) => { const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = () => rej(new Error('Konnte ' + src + ' nicht laden')); document.head.appendChild(s); }); }
async function call(msg, onProgress, transfer) {
  msg.base = CAD_BASE;
  if (initWorker()) {
    return new Promise((resolve, reject) => {
      const id = ++msgId; pending.set(id, { resolve, reject, onProgress });
      worker.postMessage(Object.assign({ id }, msg), transfer || []);
    });
  }
  if (!window.AsmWorker) { await loadScript(CAD_BASE + 'occt-import-js.js'); await loadScript(CAD_BASE + 'worker.js'); }
  await new Promise(r => setTimeout(r, 30));
  const { result } = await window.AsmWorker.handle(msg, (m) => onProgress?.(m.phase, m.value));
  return result;
}

// ======================= Analyse =======================
const PHASES = ['wasm', 'read', 'prep', 'seq'];
let readTimer = null;
function setPhase(phase, value) {
  const at = PHASES.indexOf(phase);
  $$('.cad-prog-row', ROOT).forEach(r => {
    const i = PHASES.indexOf(r.dataset.phase);
    r.classList.toggle('done', i < at); r.classList.toggle('active', i === at);
    if (r.dataset.phase !== 'read' || i !== at) r.querySelector('.v').textContent = i === at && value > 0 ? Math.round(value * 100) + ' %' : (i < at ? '✓' : '');
  });
  const bar = $('#cad-bar', ROOT); if (bar) bar.style.width = Math.round(((at + (value || 0)) / PHASES.length) * 100) + '%';
  if (phase === 'read') {
    const t0 = performance.now(); clearInterval(readTimer);
    readTimer = setInterval(() => { const r = $('.cad-prog-row[data-phase="read"].active .v', ROOT); if (r) r.textContent = Math.round((performance.now() - t0) / 1000) + ' s'; else clearInterval(readTimer); }, 500);
  }
}

// ======================= STEP mit externen Teiledateien =======================
// SolidWorks kann eine Baugruppe so exportieren, dass die Hauptdatei nur die Struktur enthält und jedes Teil
// in einer eigenen STEP-Datei liegt (DOCUMENT_FILE-Verweise). Dann werden diese Dateien mitgelesen.
const RX_GEO = /MANIFOLD_SOLID_BREP|BREP_WITH_VOIDS|SHELL_BASED_SURFACE_MODEL|FACETED_BREP|TESSELLATED_SHELL|TESSELLATED_SOLID/;
const baseName = (n) => String(n).split(/[\\/]/).pop();
const stemOf = (n) => baseName(n).toLowerCase().replace(/\.(stp|step|p21)$/i, '');
async function scanStepRefs(file) {
  if (!file || file.size > 80 * 1048576) return { refs: [], geo: true };
  const txt = await file.text();
  const refs = new Set(), re = /DOCUMENT_FILE\s*\(\s*'([^']*)'\s*,\s*'([^']*)'/g; let m;
  while ((m = re.exec(txt))) { const f = [m[1], m[2]].find(x => /\.(stp|step|p21)$/i.test(x)) || m[1]; if (f) refs.add(baseName(f)); }
  return { refs: [...refs], geo: RX_GEO.test(txt) };
}
// Welche der gewählten Dateien werden (auch verschachtelt) gebraucht, welche fehlen?
async function resolveExt() {
  const pool = S.extPool || new Map(), need = new Map(), missing = new Set();
  const find = (n) => pool.get(baseName(n).toLowerCase()) || [...pool.values()].find(f => stemOf(f.name) === stemOf(n));
  const queue = (S.extRefs || []).slice(), seen = new Set();
  while (queue.length) {
    const n = queue.shift(), k = stemOf(n); if (seen.has(k)) continue; seen.add(k);
    const f = find(n); if (!f) { missing.add(baseName(n)); continue; }
    need.set(f.name.toLowerCase(), f);
    const sub = await scanStepRefs(f); sub.refs.forEach(r => queue.push(r));
  }
  S.extNeed = need; S.extMissing = [...missing];
}
async function chooseStep(files) {
  const steps = [...files].filter(f => /\.(stp|step|p21)$/i.test(f.name));
  if (!steps.length) return toast('Bitte eine STEP-Datei (.step/.stp) wählen');
  let main = steps[0];
  if (steps.length > 1) {                     // mehrere gewählt: Hauptdatei = die, auf die keine andere verweist (und die selbst verweist)
    const info = await Promise.all(steps.map(async f => ({ f, ...(await scanStepRefs(f)) })));
    const referenced = new Set(info.flatMap(i => i.refs.map(stemOf)));
    const cands = info.filter(i => !referenced.has(stemOf(i.f.name))).sort((a, b) => b.refs.length - a.refs.length || b.f.size - a.f.size);
    main = (cands[0] || info.sort((a, b) => b.f.size - a.f.size)[0]).f;
    S.extPool = new Map(steps.filter(f => f !== main).map(f => [f.name.toLowerCase(), f]));
  } else S.extPool = S.extPool && S.stepFile && S.stepFile.name === main.name ? S.extPool : new Map();
  S.stepFile = main;
  const sc = await scanStepRefs(main);
  S.extRefs = sc.geo ? [] : sc.refs;
  await resolveExt();
  renderStart();
}
async function addExtFiles(files) {
  const add = [...files].filter(f => /\.(stp|step|p21)$/i.test(f.name));
  S.extPool = S.extPool || new Map(); add.forEach(f => S.extPool.set(f.name.toLowerCase(), f));
  await resolveExt(); renderStart();
  toast(`${add.length} STEP-Dateien übernommen – ${S.extNeed.size} davon werden gebraucht`);
}
function extPanel() {
  if (!S.stepFile || !(S.extRefs || []).length) return '';
  const miss = S.extMissing || [], got = S.extNeed ? S.extNeed.size : 0, ok = !miss.length;
  return `<div class="banner ${ok ? 'info' : ''} cad-ext" style="${ok ? '' : 'background:#fff4e5;border-color:#f0b860'}">
    <b>${ok ? '✓ Alle Teiledateien gefunden' : '📁 Diese STEP-Datei enthält nur die Baugruppenstruktur'}</b><br>
    <span class="small">${ok ? `${got} Teiledatei(en) werden mitgelesen.` : `Die Teile liegen in ${S.extRefs.length} eigenen STEP-Dateien (z. B. „${esc(S.extRefs[0])}“). Bitte den Ordner wählen, in dem sie liegen – oder alle Dateien auf einmal markieren und hierher ziehen.`}
    ${got && miss.length ? `<br>${got} gefunden, <b>${miss.length} fehlen</b>: ${esc(miss.slice(0, 6).join(', '))}${miss.length > 6 ? ' …' : ''}` : ''}</span>
    <div class="row" style="gap:8px;margin-top:8px;flex-wrap:wrap">
      <label class="btn sm ${ok ? '' : 'primary'}">📁 Ordner wählen<input type="file" id="cad-f-dir" webkitdirectory directory multiple hidden></label>
      <label class="btn sm">Dateien wählen<input type="file" id="cad-f-ext" multiple accept=".step,.stp,.STEP,.STP" hidden></label>
    </div></div>`;
}
async function analyze() {
  const err = $('#cad-err', ROOT); err.hidden = true;
  $('#cad-go', ROOT).disabled = true; $('#cad-prog', ROOT).hidden = false;
  try {
    S.bom = null;
    if (S.bomFile) {
      S.bom = await readBomFile(S.bomFile);
    }
    if (gpuLost) resetThree();                         // nach Speicherengpass: 3D-Ansicht neu aufbauen
    DIAG.ev = []; DIAG.t0 = performance.now(); DIAG.failed = false; DIAG.blank = false; DIAG.thumbs = '';
    diag(`Analyse gestartet: ${S.stepFile.name} (${(S.stepFile.size / 1048576).toFixed(1)} MB)`);
    setPhase('wasm', 0);
    const buf = await S.stepFile.arrayBuffer();
    const detail = S.detail === 'auto' || !S.detail ? autoDetail(S.stepFile.size) : S.detail;
    let ext = null; const transfer = [buf];
    if (S.extNeed && S.extNeed.size) {
      ext = {}; for (const [k, f] of S.extNeed) { const b = await f.arrayBuffer(); ext[k] = b; transfer.push(b); }
      diag(`Externe Teiledateien: ${S.extNeed.size}${(S.extMissing || []).length ? `, fehlen: ${S.extMissing.length}` : ''}`);
    } else if ((S.extRefs || []).length) diag(`Datei verweist auf ${S.extRefs.length} Teiledateien – keine gewählt`);
    const res = await call({ type: 'parse', buffer: buf, mesh: DETAIL_MESH[detail], split: window.CAD_SPLIT, ext }, setPhase, transfer);
    const tri = res.parts.reduce((a, p) => a + p.idx.length / 3, 0);
    console.info(`[CAD] ${res.parts.length} Teile, ${(tri / 1e6).toFixed(2)} Mio. Dreiecke, Detailgrad ${detail}`);
    S.loadInfo = { parts: res.parts.length, tri, detail, empty: res.parts.filter(p => !p.idx.length).length };
    diag(`Eingelesen: ${res.parts.length} Teile, ${tri.toLocaleString('de-DE')} Dreiecke (Detailgrad ${DETAILS.find(d => d[0] === detail)[1]})`);
    const I = res.info || {};
    if (I.docs) diag(`Teiledateien: ${I.extRead || 0} gelesen${(I.missing || []).length ? `, ${I.missing.length} fehlen (${I.missing.slice(0, 8).join(', ')}${I.missing.length > 8 ? ' …' : ''})` : ''}`);
    if (/split/.test(I.mode || '')) diag(`Zerlegt gelesen${I.mode === 'whole→split' ? ' (zweiter Versuch)' : ''}: ${I.products} Bauteile, ${I.withGeo} mit Geometrie, ${I.occurrences} Einbauten${I.failed ? `, ${I.failed} ohne Oberfläche` : ''}`);
    diag(`STEP-Leser: Speicher ${I.heapMB ?? '?'} MB von 2048 MB · Netze ${I.meshes ?? '–'} · Punkte ${(I.verts ?? 0).toLocaleString('de-DE')} · Dreiecke ${(I.tris ?? 0).toLocaleString('de-DE')}`);
    if (I.scan) {
      const sc = I.scan;
      diag(`Dateiinhalt: Schema ${sc.schema || '?'} · System ${sc.system || '?'} · Einheit ${sc.unit || '?'}`);
      diag('Geometriearten: ' + (sc.error ? 'Fehler ' + sc.error : Object.entries(sc.types || {}).map(([k, v]) => `${k} ${v.toLocaleString('de-DE')}`).join(', ') || 'keine erkannt'));
    }
    (I.log || []).slice(-25).forEach(l => diag('Leser: ' + l));
    if (!tri) {
      const sc = I.scan || {}, ty = sc.types || {};
      const tess = (ty.TRIANGULATED_FACE || 0) + (ty.COMPLEX_TRIANGULATED_FACE || 0) + (ty.TESSELLATED_SOLID || 0) + (ty.TESSELLATED_SHELL || 0);
      const solids = (ty.MANIFOLD_SOLID_BREP || 0) + (ty.BREP_WITH_VOIDS || 0) + (ty.FACETED_BREP || 0) + (ty.SHELL_BASED_SURFACE_MODEL || 0);
      let why = 'Die Datei wurde gelesen (' + res.parts.length + ' Teile), aber es ließ sich keine darstellbare Geometrie erzeugen.';
      if (!solids && tess) why += ' Die Datei enthält nur vorvernetzte AP242-Daten. Bitte in SolidWorks als STEP AP214 exportieren.';
      else if (!solids && !tess && (ty.DOCUMENT_FILE || (S.extRefs || []).length)) why += ` Die Datei enthält nur die Baugruppenstruktur, die Teile liegen in ${ty.DOCUMENT_FILE || S.extRefs.length} eigenen STEP-Dateien. Bitte oben bei „3D-Modell“ zusätzlich den Ordner mit diesen Teiledateien wählen (oder alle Dateien gemeinsam markieren).`;
      else if (!solids && !tess) why += ' In der Datei sind keine Volumenkörper enthalten (nur Baugruppenstruktur). Bitte beim Export „Volumenkörper/Flächen“ statt nur Struktur wählen.';
      else if (I.heapMB >= 1900) why += ' Der Speicher des STEP-Lesers war voll. Bitte die Baugruppe vereinfacht oder in Unterbaugruppen exportieren.';
      else why += ' Bitte die Diagnose unten kopieren und an den Ersteller schicken.';
      throw new Error(why);
    }
    clearInterval(readTimer);
    buildParts(res);
    autoMatch();
    diag('Reihenfolge wird berechnet …');
    await runSequence();
    diag(`Reihenfolge fertig: ${S.steps.length} Schritte`);
    S.analyzed = true; thumbs.clear(); S.workerHasParts = true;
    S.stepName = S.stepFile.name; S.stepSize = S.stepFile.size; S.bomName = S.bomFile ? S.bomFile.name : '';
    render(); histReset();
    createSession();
  } catch (e) {
    console.error(e); clearInterval(readTimer);
    const msg = String(e.message || e);
    DIAG.failed = true; diag('Abbruch: ' + msg);
    err.textContent = /memory|allocation|out of bounds|abort|oom/i.test(msg) && !/darstellbare Geometrie/.test(msg)
      ? 'Für dieses Modell reicht der Arbeitsspeicher des Browsers nicht. Bitte Detailgrad „Grob“ wählen und erneut starten – oder die Baugruppe in SolidWorks vereinfacht exportieren (z. B. ohne Gewinde/Normteile-Details).'
      : msg;
    err.hidden = false;
    const d = $('#cad-diag', ROOT);
    if (d) { d.open = true; updateDiag(); } else err.insertAdjacentHTML('afterend', diagBlock(true));
    $('#cad-go', ROOT).disabled = false;
  }
}
// Gleiche Teile mit durchnummerierten Namen („…ISO7380-2-5“, „…-2-7“, „Halter<3>“, „Clip (2)“) zusammenfassen –
// aber nur, wenn die Teile auch geometrisch gleich sind (gleiche Dreiecke, gleiche Oberfläche). So bleiben z. B.
// verschieden lange Kabel mit fortlaufender Nummer getrennt.
const RX_INST = /(?:\s*[-.:#]\s*|\s+|\s*<\s*|\s*\(\s*)\d{1,4}\s*[>)]?$/;
function partSig(p) {
  if (p._sig) return p._sig;
  const a = p.geom.getAttribute('position').array, ix = p.geom.getIndex() ? p.geom.getIndex().array : null;
  const nt = ix ? ix.length / 3 : a.length / 9; let area = 0;
  for (let t = 0; t < nt; t++) {
    const i0 = (ix ? ix[t * 3] : t * 3) * 3, i1 = (ix ? ix[t * 3 + 1] : t * 3 + 1) * 3, i2 = (ix ? ix[t * 3 + 2] : t * 3 + 2) * 3;
    const ux = a[i1] - a[i0], uy = a[i1 + 1] - a[i0 + 1], uz = a[i1 + 2] - a[i0 + 2], vx = a[i2] - a[i0], vy = a[i2 + 1] - a[i0 + 1], vz = a[i2 + 2] - a[i0 + 2];
    area += Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2;
  }
  return (p._sig = { nt, area });
}
function mergeInstanceNames() {
  const by = new Map();
  S.parts.forEach(p => { const base = p.clean.replace(RX_INST, '').trim(); if (base && base !== p.clean && base.length >= 3) { if (!by.has(base)) by.set(base, []); by.get(base).push(p); } });
  // Teile, die schon genau den Grundnamen tragen, gehören auch dazu
  S.parts.forEach(p => { if (by.has(p.clean)) by.get(p.clean).push(p); });
  let n = 0;
  for (const [base, list] of by) {
    if (list.length < 2) continue;
    const used = new Set();
    for (const p of list) {
      if (used.has(p)) continue;
      const sp = partSig(p), same = list.filter(q => !used.has(q) && (() => { const sq = partSig(q); return sq.nt === sp.nt && Math.abs(sq.area - sp.area) <= Math.max(sp.area, sq.area) * 0.002 + 1e-6; })());
      if (same.length < 2) continue;
      same.forEach(q => { used.add(q); if (q.clean !== base) { q.clean = base; n++; } });
    }
  }
  if (n) diag(`${n} durchnummerierte Teile zusammengefasst`);
}
function buildParts(res) {
  disposeScene();
  S.parts = res.parts.map(p => {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(p.pos, 3));
    if (p.nrm && p.nrm.some(v => v !== 0)) g.setAttribute('normal', new THREE.BufferAttribute(p.nrm, 3)); else g.computeVertexNormals();
    g.setIndex(new THREE.BufferAttribute(p.idx, 1));
    g.computeBoundingBox();
    return { id: p.id, name: p.name, clean: cleanName(p.name), asm: p.asm || [], geom: g, box: g.boundingBox.clone() };
  });
  stripAsm(); mergeInstanceNames();
  if (typeof window !== 'undefined' && window.CAD_DEBUG) Object.assign(window.CAD_DEBUG, { S, mergeInstanceNames, stepGroups });
  const rn = res.rootName || '';
  const segs = rn.split('_'); const last = segs.length > 1 ? segs[segs.length - 1] : '';
  if (/\d{3,}/.test(last)) { S.meta.title = segs.slice(0, -1).join('_').trim(); S.meta.art = last.trim(); }
  else { S.meta.title = rn || S.stepFile.name.replace(/\.(step|stp)$/i, ''); S.meta.art = ''; }
  buildScene();
}
async function runSequence() {
  const units = S.parts.map(p => {
    const label = labelOf(p);
    return { id: p.id, label, group: groupOf(p), fastener: RX_FAST.test(label), elastic: RX_ELASTIC.test(label) && !RX_FAST.test(label) };
  });
  setPhase('prep', 0);
  if (!S.workerHasParts) {
    const ps = S.parts.map(p => ({ id: p.id, name: p.name, pos: p.geom.getAttribute('position').array.slice(), nrm: (p.geom.getAttribute('normal')?.array || new Float32Array(0)).slice(), idx: p.geom.getIndex().array.slice() }));
    await call({ type: 'load', parts: ps }, null, ps.flatMap(p => [p.pos.buffer, p.nrm.buffer, p.idx.buffer]));
    S.workerHasParts = true;
  }
  // Unterbaugruppen und Einpressteile gehen als je EIN starres Teil in die Reihenfolge ein
  const off = new Set(S.meta.subOff || []);
  const user = (S.meta.userUnits || []).filter(u => u.ids.length > 1 && u.ids.every(id => S.parts[id]));
  const inUser = new Set(user.flatMap(u => u.ids));
  const merge = user.map(u => ({ key: u.key, name: u.name, ids: u.ids.slice() }))
    .concat(S.meta.subJoin !== false ? subAssemblies().filter(g => !off.has(g.key) && !g.ids.some(id => inUser.has(id))).map(g => ({ key: g.key, name: g.name, ids: g.ids })) : []);
  const pem = S.meta.pemJoin !== false ? S.parts.filter(isPem).map(p => p.id) : [];
  const r = await call({ type: 'sequence', units, upAxis: S.meta.upAxis, merge, pem }, setPhase);
  S.contacts = new Map(S.parts.map(p => [p.id, new Set()]));
  for (const [a, b] of r.contacts) { S.contacts.get(a).add(b); S.contacts.get(b).add(a); }
  S.boxVol = r.boxes.map(b => b.vol);
  S.warnings = r.warnings;
  S.steps = r.steps.map(s => ({
    uid: rid(), parts: s.parts.slice(), dir: s.removeDir,
    kind: s.base ? 'base' : s.sub ? 'sub' : s.fastener ? 'fast' : 'part',
    title: '', text: '', note: '', tools: '', auto: true, cam: null,
  }));
  S.sel = 0;
  const userBy = new Map(user.map(u => [u.key, u]));
  S.units = (r.groups || []).map(g => Object.assign({}, g, userBy.has(g.key) ? { kind: 'user', art: userBy.get(g.key).art } : {}, { name: g.kind === 'pem' ? labelOf(S.parts[g.main]) : g.name }));
  for (const g of S.units) {
    const st = S.steps.find(x => x.parts.includes(g.main)); if (!st) continue;
    st.main = g.main; if ((g.kind === 'sub' || g.kind === 'user') && st.parts.every(id => g.ids.includes(id))) st.unit = g.name;
    if (st.kind === 'fast') st.kind = 'part';
  }
  const nu = S.units.length;
  if (nu) diag(`Einheiten zusammengefasst: ${S.units.filter(g => g.kind === 'sub').length} Unterbaugruppe(n), ${S.units.filter(g => g.kind === 'pem').length} Blechteil(e) mit Einpressteilen`);
  regenTexts();
}



// ======================= Unterbaugruppen & Einpressteile als Einheit =======================
// Unterbaugruppen aus dem CAD (z. B. Blech mit Einpressmuttern) und Einpressteile, die an einem Blechteil sitzen,
// werden gemeinsam in EINEM Schritt gezeigt – sie kommen ja schon vormontiert an die Linie.
const RX_PEM = /einpress|press-?in|\bpem\b|einniet|nietmutter|blindnietmutter|rivkle|nietbolzen|einpressbolzen|einpressmutter|\b(s|cls|cld|sp|fh|fhs|fhls|bso|so|soa|kfs2?|kf2|ks|pfhv|tso)[-_ ]?m?\d/i;
function stripAsm() {                       // gemeinsame obere Ebenen (z. B. die Gesamtbaugruppe) entfernen
  const all = S.parts.map(p => p.asm || []);
  let n = 0;
  while (all.length && all.every(a => a.length > n && a[n].k === all[0][n].k)) n++;
  if (n) S.parts.forEach(p => { p.asm = (p.asm || []).slice(n); });
}
function subAssemblies() {
  const m = new Map();
  S.parts.forEach(p => { const a = p.asm && p.asm[0]; if (!a) return; if (!m.has(a.k)) m.set(a.k, { key: a.k, name: cleanName(a.n) || a.n || 'Baugruppe', ids: [] }); m.get(a.k).ids.push(p.id); });
  return [...m.values()].filter(g => g.ids.length > 1);
}
const isPem = (p) => RX_PEM.test(p.name) || RX_PEM.test(labelOf(p));
const unitOf = (id) => (S.units || []).find(g => g.ids.includes(id));


// ======================= Eigene Baugruppen & Baugruppen als eigene Anleitung =======================
// Eigene Baugruppe: beliebige Teile werden zu EINER Einheit (ein Schritt, eine Stücklistenzeile mit eigener Art.-Nr.).
// Entkoppeln: eine Baugruppe (aus dem CAD oder selbst gebildet) wird ein eigenes Projekt mit eigenen Arbeitsschritten;
// im Hauptprojekt bleibt sie ein Schritt mit einer Zeile.
function askUnit(title, name, art) {
  return new Promise(res => {
    const bomRows = S.bom ? S.bom.rows : [];
    const ov = document.createElement('div'); ov.className = 'cad-modal';
    ov.innerHTML = `<div class="cad-modal-box" role="dialog" aria-modal="true" aria-labelledby="cad-mu-h">
      <h3 id="cad-mu-h" style="margin:0 0 10px">${esc(title)}</h3>
      <label class="f" for="cad-mu-n">Name der Baugruppe</label><input id="cad-mu-n" value="${esc(name || '')}" placeholder="z. B. Blech links mit Einpressmuttern">
      <label class="f" for="cad-mu-a" style="margin-top:8px">Artikelnummer (für die Stückliste)</label><input id="cad-mu-a" value="${esc(art || '')}" list="cad-mu-l" placeholder="optional">
      <datalist id="cad-mu-l">${bomRows.map(b => `<option value="${esc(b.art)}">${esc(b.pos + ' · ' + b.name)}</option>`).join('')}</datalist>
      <div class="row" style="gap:8px;justify-content:flex-end;margin-top:14px"><button class="btn ghost" data-x="0">Abbrechen</button><button class="btn primary" data-x="1">Übernehmen</button></div></div>`;
    document.body.appendChild(ov);
    const n = ov.querySelector('#cad-mu-n'), a = ov.querySelector('#cad-mu-a');
    a.addEventListener('change', () => { const b = bomRows.find(r => r.art === a.value); if (b && (!n.value || n.value === name)) n.value = b.name; });
    const done = (ok) => { ov.remove(); res(ok ? { name: n.value.trim() || name || 'Baugruppe', art: a.value.trim() } : null); };
    ov.addEventListener('click', e => { const x = e.target.closest('[data-x]'); if (x) done(x.dataset.x === '1'); else if (e.target === ov) done(false); });
    ov.addEventListener('keydown', e => { if (e.key === 'Escape') done(false); if (e.key === 'Enter') done(true); });
    setTimeout(() => { n.focus(); n.select(); }, 30);
  });
}
const unitArt = (g) => g.art || (bomByName(g.name) || {}).art || '';
async function makeUserUnit(ids) {
  ids = [...new Set(ids)].filter(id => S.parts[id]);
  if (ids.length < 2) return toast('Bitte mindestens zwei Teile wählen');
  const main = ids.slice().sort((a, b) => (S.boxVol[b] || 0) - (S.boxVol[a] || 0))[0];
  const r = await askUnit('Baugruppe bilden (' + ids.length + ' Teile)', labelOf(S.parts[main]) + ' (Baugruppe)', '');
  if (!r) return;
  const curUid0 = S.steps[S.sel]?.uid, curIdx0 = S.sel;
  // andere eigene Baugruppen verlieren diese Teile
  S.meta.userUnits = (S.meta.userUnits || []).map(u => Object.assign({}, u, { ids: u.ids.filter(x => !ids.includes(x)) })).filter(u => u.ids.length > 1);
  const key = 'u' + rid();
  S.meta.userUnits.push({ key, name: r.name, art: r.art, ids: ids.slice() });
  // Schritt: dort, wo das letzte der Teile montiert wird – die Baugruppe bekommt ihn für sich allein
  const idxOf = (id) => S.steps.findIndex(st => st.kind !== 'wire' && st.parts.includes(id));
  let ti = Math.max(...ids.map(idxOf)); let target = ti >= 0 ? S.steps[ti] : null;
  if (!target || target.parts.some(id => !ids.includes(id))) {
    const own = { uid: rid(), parts: [], dir: target ? target.dir : -1, kind: 'part', title: '', text: '', note: '', tools: '', auto: true, cam: null };
    S.steps.splice(target ? S.steps.indexOf(target) + 1 : S.steps.length, 0, own); target = own;
  }
  for (const id of ids) { const f = S.steps.find(st => st.parts.includes(id)); if (f && f !== target) f.parts = f.parts.filter(x => x !== id); if (!target.parts.includes(id)) target.parts.push(id); }
  if (target.kind === 'fast' || target.kind === 'sub') target.kind = 'part';
  S.units = (S.units || []).filter(g => !g.ids.some(x => ids.includes(x)));
  S.units.push({ kind: 'user', key, name: r.name, art: r.art, ids: ids.slice(), main });
  target.unit = r.name; target.main = main; target.auto = true; delete target.matVis;
  picked.clear(); stepSel.clear();
  const keepUid = curUid0, keepIdx = curIdx0;
  afterChange();
  const still = S.steps.findIndex(x => x.uid === keepUid);
  S.sel = Math.max(0, Math.min(S.steps.length - 1, still >= 0 ? still : keepIdx)); refreshSel();
  toast(`Baugruppe „${r.name}“ gebildet (${ids.length} Teile) – in der Stückliste nur noch eine Zeile`);
}

// Neue Baugruppe oder zu einer bestehenden hinzufügen?
function askUnitTarget(n) {
  const list = unitList();
  if (!list.length) return Promise.resolve('new');
  return new Promise(res => {
    const ov = document.createElement('div'); ov.className = 'cad-modal';
    ov.innerHTML = `<div class="cad-modal-box" role="dialog" aria-modal="true" aria-labelledby="cad-ut-h">
      <h3 id="cad-ut-h" style="margin:0 0 10px">${n} Teil${n === 1 ? '' : 'e'} …</h3>
      <div class="stack" style="gap:6px">
        <button class="btn block" data-t="new">📦 Neue Baugruppe bilden</button>
        <div class="tiny" style="margin-top:4px">… oder zu einer bestehenden Baugruppe hinzufügen:</div>
        ${list.map(g => `<button class="btn block ghost" data-t="${esc(g.key)}" style="justify-content:flex-start;text-align:left">${g.kind === 'user' ? '📦' : '🧩'} ${esc(g.name)} <span class="tiny muted">&nbsp;${g.ids.length} Teile${(S.meta.children || {})[g.key] ? ' · hat eigene Anleitung' : ''}</span></button>`).join('')}
      </div>
      <div class="row" style="justify-content:flex-end;margin-top:12px"><button class="btn ghost" data-t="">Abbrechen</button></div></div>`;
    document.body.appendChild(ov);
    const done = (v) => { ov.remove(); res(v); };
    ov.addEventListener('click', e => { const x = e.target.closest('[data-t]'); if (x) done(x.dataset.t || null); else if (e.target === ov) done(null); });
    ov.addEventListener('keydown', e => { if (e.key === 'Escape') done(null); });
    setTimeout(() => ov.querySelector('[data-t]')?.focus(), 30);
  });
}
async function unitAction(ids) {
  ids = [...new Set(ids)].filter(id => S.parts[id]);
  if (!ids.length) return toast('Keine Teile gewählt');
  const t = await askUnitTarget(ids.length);
  if (!t) return;
  if (t === 'new') return makeUserUnit(ids);
  return addToUnit(t, ids);
}
// Weitere Teile (bzw. ganze Schritte) nachträglich in eine Baugruppe aufnehmen
async function addToUnit(key, ids) {
  const g = (S.units || []).find(x => x.key === key); if (!g) return;
  ids = ids.filter(id => !g.ids.includes(id)); if (!ids.length) return toast('Diese Teile gehören schon zur Baugruppe');
  // CAD-Unterbaugruppe wird dabei zur eigenen Baugruppe (gleicher Name, gleicher Schlüssel)
  S.meta.userUnits = (S.meta.userUnits || []).map(u => Object.assign({}, u, { ids: u.ids.filter(x => !ids.includes(x)) })).filter(u => u.ids.length > 1 || u.key === key);
  let u = S.meta.userUnits.find(x => x.key === key);
  if (!u) { u = { key, name: g.name, art: unitArt(g), ids: g.ids.slice() }; S.meta.userUnits.push(u); }
  u.ids = [...new Set(u.ids.concat(ids))];
  // andere Einheiten geben die Teile ab
  S.units = (S.units || []).map(x => x.key === key ? x : Object.assign({}, x, { ids: x.ids.filter(id => !ids.includes(id)) })).filter(x => x.key === key || x.ids.length > 1);
  // Position merken: danach beim selben Schritt bzw. dem nächsten weitermachen – nicht in die Baugruppe springen
  const curUid = S.steps[S.sel]?.uid, curIdx = S.sel;
  const srcSteps = new Map();   // für die eigene Anleitung: Teile je Herkunftsschritt
  const target = S.steps.find(st => st.kind !== 'wire' && st.parts.includes(g.main));
  for (const id of ids) {
    const f = S.steps.find(st => st.parts.includes(id));
    if (f) { if (!srcSteps.has(f)) srcSteps.set(f, []); srcSteps.get(f).push(id); }
    if (f && f !== target) f.parts = f.parts.filter(x => x !== id);
    if (target && !target.parts.includes(id)) target.parts.push(id);
  }
  g.kind = 'user'; g.art = u.art; g.ids = u.ids.slice();
  if (target) { target.unit = g.name; target.main = g.main; }
  picked.clear(); stepSel.clear();
  const child = (S.meta.children || {})[key];
  afterChange();
  const still = S.steps.findIndex(x => x.uid === curUid);
  S.sel = Math.max(0, Math.min(S.steps.length - 1, still >= 0 ? still : curIdx)); refreshSel();
  if (child) {
    const groups = [...srcSteps.entries()].map(([st, list]) => ({ ids: list, dir: st.dir, title: st.auto ? '' : st.title, text: st.auto ? '' : st.text, tools: st.tools || '' }));
    const n = await appendToChild(child, groups);
    toast(`${ids.length} Teil${ids.length === 1 ? '' : 'e'} zu „${g.name}“ hinzugefügt – in ihrer Anleitung als ${n} neue${n === 1 ? 'r' : ''} Schritt${n === 1 ? '' : 'e'} am Ende`);
  } else toast(`${ids.length} Teil${ids.length === 1 ? '' : 'e'} zu „${g.name}“ hinzugefügt`);
}
// Teile an eine schon angelegte Baugruppen-Anleitung anhängen (Geometrie + je Herkunftsschritt ein neuer Schritt am Ende)
async function appendToChild(childId, groups) {
  const rec = await CDB.get(childId), geo = await CDB.geom(childId); if (!rec || !geo) return 0;
  const st = rec.state, base = st.parts.length;
  const chunks = [geo.blob], layout = geo.layout.slice();
  const add = groups.flatMap(gr => gr.ids);
  const newId = new Map(add.map((id, i) => [id, base + i]));
  for (const id of add) {
    const p = S.parts[id], pos = p.geom.getAttribute('position').array, nrm = p.geom.getAttribute('normal')?.array || new Float32Array(0), idx = p.geom.getIndex().array;
    layout.push([pos.length, nrm.length, idx.length]); chunks.push(pos, nrm, idx);
    st.parts.push({ id: newId.get(id), name: p.name, asm: [] });
    st.boxVol = st.boxVol || []; st.boxVol[newId.get(id)] = S.boxVol[id] || 0;
    st.contacts = st.contacts || []; st.contacts.push([newId.get(id), []]);
    // Stückliste der Baugruppe ergänzen
    const bi = S.match[p.name];
    if (st.bom && bi >= 0 && st.match[p.name] === undefined) {
      const row = S.bom.rows[bi]; let j = st.bom.rows.findIndex(r => r.art === row.art && r.name === row.name);
      if (j < 0) { j = st.bom.rows.length; st.bom.rows.push(row); }
      st.match[p.name] = j;
    } else if (st.match && st.match[p.name] === undefined) st.match[p.name] = -1;
  }
  for (const gr of groups) st.steps.push({ uid: rid(), parts: gr.ids.map(id => newId.get(id)), dir: gr.dir ?? -1, kind: 'part', title: gr.title || '', text: gr.text || '', note: '', tools: gr.tools || '', auto: !gr.title, cam: null, added: true });
  await CDB.putGeom({ id: childId, layout, blob: new Blob(chunks) });
  await CDB.put(Object.assign({}, rec, { savedAt: Date.now(), nParts: st.parts.length, nSteps: st.steps.length, state: st }));
  return groups.length;
}


// ---------- Teile wieder aus Baugruppen lösen ----------
// Die Teile verlassen die Baugruppe (stehen wieder einzeln in der Stückliste). newStep: sie bekommen einen eigenen Schritt
// direkt nach der Baugruppe; sonst bleiben sie, wo sie gerade hingeschoben wurden. Hat die Baugruppe eine eigene
// Anleitung, werden sie dort ebenfalls herausgenommen.
function unitsTouching(ids) { return (S.units || []).filter(g => (g.kind === 'sub' || g.kind === 'user' || g.kind === 'pem') && g.ids.some(id => ids.includes(id))); }
async function detachFromUnits(ids, newStep) {
  const units = unitsTouching(ids); if (!units.length) return 0;
  const childJobs = [];
  let n = 0;
  for (const g of units) {
    const out = g.ids.filter(id => ids.includes(id)); if (!out.length) continue;
    n += out.length;
    const unitStep = S.steps.find(st => st.kind !== 'wire' && st.parts.includes(g.main));
    const rest = g.ids.filter(id => !ids.includes(id));
    // eigene Baugruppe merken (CAD-Unterbaugruppe wird dabei zur eigenen mit gleichem Namen)
    S.meta.userUnits = S.meta.userUnits || [];
    let u = S.meta.userUnits.find(x => x.key === g.key);
    if (!u && g.kind !== 'pem') { u = { key: g.key, name: g.name, art: unitArt(g), ids: g.ids.slice() }; S.meta.userUnits.push(u); }
    if (u) u.ids = rest.slice();
    if (rest.length < 2) {                              // zu klein → Baugruppe auflösen
      S.units = S.units.filter(x => x !== g); S.meta.userUnits = S.meta.userUnits.filter(x => x.key !== g.key);
      if (unitStep) { delete unitStep.unit; delete unitStep.main; }
    } else {
      g.ids = rest; if (g.kind === 'sub') { g.kind = 'user'; g.art = unitArt(g); }
      if (!rest.includes(g.main)) { g.main = rest.slice().sort((a, b) => (S.boxVol[b] || 0) - (S.boxVol[a] || 0))[0]; if (unitStep) unitStep.main = g.main; }
    }
    if (newStep && unitStep) {
      const own = { uid: rid(), parts: [], dir: unitStep.dir, kind: out.every(id => RX_FAST.test(labelOf(S.parts[id]))) ? 'fast' : 'part', title: '', text: '', note: '', tools: '', auto: true, cam: null };
      unitStep.parts = unitStep.parts.filter(id => !out.includes(id)); own.parts = out.slice();
      S.steps.splice(S.steps.indexOf(unitStep) + 1, 0, own);
    }
    const child = (S.meta.children || {})[g.key]; if (child) childJobs.push(removeFromChild(child, out));
  }
  if (childJobs.length) await Promise.all(childJobs);
  return n;
}
async function detachAction(ids) {
  const ctx = posCtx();
  const units = unitsTouching(ids);
  const n = await detachFromUnits(ids, true); if (!n) return toast('Diese Teile gehören zu keiner Baugruppe');
  picked.clear(); renderPickBox();
  afterChange(); stayNear(ctx); refreshSel();
  toast(`${n} Teil${n === 1 ? '' : 'e'} aus „${units.map(g => g.name).join('“, „')}“ gelöst – jetzt eigener Schritt direkt danach${units.some(g => (S.meta.children || {})[g.key]) ? ' (auch in der Baugruppen-Anleitung entfernt)' : ''}`);
}
// In einer schon angelegten Baugruppen-Anleitung die Teile herausnehmen (gleiche Geometrie → gleicher Name und gleiche Lage)
async function removeFromChild(childId, ids) {
  const rec = await CDB.get(childId), geo = await CDB.geom(childId); if (!rec || !geo) return 0;
  const st = rec.state, buf = await geo.blob.arrayBuffer(); let off = 0; const pos = [];
  geo.layout.forEach(([np, nn, ni]) => { pos.push(new Float32Array(buf, off, np)); off += (np + nn + ni) * 4; });
  const center = (a) => { let mn = [1e30, 1e30, 1e30], mx = [-1e30, -1e30, -1e30]; for (let i = 0; i < a.length; i++) { const k = i % 3; if (a[i] < mn[k]) mn[k] = a[i]; if (a[i] > mx[k]) mx[k] = a[i]; } return mn.map((v, k) => (v + mx[k]) / 2); };
  const gone = new Set();
  for (const id of ids) {
    const p = S.parts[id], c = p.box.getCenter(new THREE.Vector3()).toArray();
    let best = -1, bd = Infinity;
    st.parts.forEach((q, i) => { if (q.name !== p.name || gone.has(q.id)) return; const cc = center(pos[i]); const d = Math.hypot(cc[0] - c[0], cc[1] - c[1], cc[2] - c[2]); if (d < bd) { bd = d; best = q.id; } });
    if (best >= 0 && bd < 1) gone.add(best);
  }
  if (!gone.size) return 0;
  st.steps.forEach(x => { x.parts = x.parts.filter(id => !gone.has(id)); });
  st.steps = st.steps.filter(x => x.parts.length || x.kind === 'wire');
  st.sel = Math.min(st.sel || 0, Math.max(0, st.steps.length - 1));
  await CDB.put(Object.assign({}, rec, { savedAt: Date.now(), nSteps: st.steps.length, state: st }));
  return gone.size;
}

async function editUserUnit(key) {
  const u = (S.meta.userUnits || []).find(x => x.key === key); if (!u) return;
  const r = await askUnit('Baugruppe bearbeiten', u.name, u.art); if (!r) return;
  u.name = r.name; u.art = r.art;
  const g = (S.units || []).find(x => x.key === key); if (g) { g.name = r.name; g.art = r.art; }
  S.steps.forEach(st => { if (g && st.main === g.main && st.unit) st.unit = r.name; });
  afterChange(); renderIns();
}
function dissolveUnit(key) {
  S.meta.userUnits = (S.meta.userUnits || []).filter(u => u.key !== key);
  const g = (S.units || []).find(x => x.key === key);
  S.units = (S.units || []).filter(x => x.key !== key);
  if (g) S.steps.forEach(st => { if (st.main === g.main) { delete st.unit; delete st.main; } });
  afterChange(); renderIns(); toast('Baugruppe aufgelöst – die Teile stehen wieder einzeln in der Stückliste');
}
function unitList() { return (S.units || []).filter(g => g.kind === 'sub' || g.kind === 'user'); }

// Baugruppen als eigene Projekte anlegen (jeweils mit eigener Reihenfolge); danach zurück ins Hauptprojekt
async function spinOff(keys) {
  const units = keys.map(k => (S.units || []).find(g => g.key === k)).filter(Boolean);
  if (!units.length) return;
  if (!S.sessionId) return toast('Bitte zuerst speichern');
  await saveNow();
  const stop = API?.busy ? API.busy(units.length === 1 ? `„${units[0].name}“ wird als eigenes Projekt angelegt …` : `${units.length} Baugruppen werden als eigene Projekte angelegt …`) : () => {};
  const keep = {}; ['parts', 'steps', 'bom', 'match', 'contacts', 'boxVol', 'warnings', 'units', 'meta', 'elec', 'sel', 'sessionId', 'takenAt', 'projectId', 'stepName', 'stepSize', 'bomName'].forEach(k => { keep[k] = S[k]; });
  const arts = units.map(unitArt);
  const made = [];
  try {
    for (const [ui, u] of units.entries()) {
      const ids = u.ids.slice().sort((a, b) => a - b);
      const parts = ids.map((id, i) => {
        const p = keep.parts[id], asm = p.asm || [], k = asm.findIndex(a => a.k === u.key);
        return { id: i, name: p.name, clean: p.clean, asm: k >= 0 ? asm.slice(k + 1) : asm.slice(), geom: p.geom, box: p.box };
      });
      // Stückliste: nur die Zeilen dieser Teile
      let bom = null; const match = {};
      if (keep.bom) {
        const rows = [], map = new Map();
        for (const p of parts) { const i = keep.match[p.name]; if (i >= 0 && !map.has(i)) { map.set(i, rows.length); rows.push(keep.bom.rows[i]); } match[p.name] = i >= 0 ? map.get(i) : -1; }
        bom = Object.assign({}, keep.bom, { rows });
      } else parts.forEach(p => { match[p.name] = -1; });
      Object.assign(S, { parts, bom, match, elec: null, sel: 0, takenAt: null, projectId: null, units: [], warnings: [], workerHasParts: false,
        stepName: keep.stepName, stepSize: keep.stepSize, bomName: keep.bomName,
        meta: { title: u.name, art: arts[ui], upAxis: keep.meta.upAxis, explode: keep.meta.explode !== false, ghost: false, pemJoin: keep.meta.pemJoin, subJoin: keep.meta.subJoin,
          parent: { id: keep.sessionId, title: keep.meta.title, art: keep.meta.art } } });
      await runSequence();
      await createSession();
      made.push({ key: u.key, id: S.sessionId, name: u.name });
    }
  } catch (e) { console.error(e); toast('Anlegen fehlgeschlagen: ' + (e.message || e)); }
  finally {
    Object.assign(S, keep); S.workerHasParts = false;
    S.meta.children = Object.assign({}, S.meta.children || {}); made.forEach(m => { S.meta.children[m.key] = m.id; });
    stop();
  }
  await saveNow(); thumbs.clear(); renderWork(); scheduleThumbs();
  if (made.length) API.toast(made.length === 1 ? `„${made[0].name}“ ist jetzt ein eigenes Projekt mit ${''}eigenen Arbeitsschritten` : `${made.length} Baugruppen als eigene Projekte angelegt (unter „Angefangene Projekte“)`,
    { label: made.length === 1 ? 'Öffnen' : 'Erste öffnen', run: () => openSession(made[0].id) });
}
function unitsPanel() {
  const list = unitList();
  const ch = S.meta.children || {};
  return `<div class="sect">Baugruppen</div>
  <div class="card stack">
    <div class="tiny">Baugruppen erscheinen in der Stückliste als <b>eine</b> Zeile. Eigene Baugruppen bildest du, indem du im 3D Teile mit Strg + Klick wählst (oder links mehrere Schritte) und „📦 Baugruppe …“ antippst. Dort lassen sich auch nachträglich weitere Teile oder Schritte zu einer bestehenden Baugruppe hinzufügen – hat sie schon eine eigene Anleitung, kommen sie dort als neue Schritte ans Ende.</div>
    ${list.length ? `<div class="cad-unitlist">${list.map(g => `<div class="cad-unit">
        <div style="min-width:0"><b>${g.kind === 'user' ? '📦' : '🧩'} ${esc(g.name)}</b> <span class="tiny muted">${g.ids.length} Teile${unitArt(g) ? ' · ' + esc(unitArt(g)) : ''}${g.kind === 'sub' ? ' · aus dem CAD' : ''}</span>
          ${ch[g.key] ? '<div class="tiny" style="color:var(--ok)">✓ eigene Anleitung angelegt</div>' : ''}</div>
        <div class="row" style="gap:4px;flex-shrink:0">
          ${ch[g.key] ? `<button class="btn sm" data-cad="unit-open" data-id="${ch[g.key]}">Öffnen</button>` : `<button class="btn sm" data-cad="unit-spin" data-key="${esc(g.key)}" title="Eigenes Projekt mit eigenen Arbeitsschritten anlegen">➜ eigene Anleitung</button>`}
          ${g.kind === 'user' ? `<button class="btn sm ghost" data-cad="unit-edit" data-key="${esc(g.key)}" aria-label="Bearbeiten">✎</button><button class="btn sm ghost" data-cad="unit-del" data-key="${esc(g.key)}" title="Baugruppe auflösen">Auflösen</button>` : ''}
        </div></div>`).join('')}</div>
      ${list.filter(g => !ch[g.key]).length > 1 ? `<button class="btn block" data-cad="unit-spinall">Alle ${list.filter(g => !ch[g.key]).length} Baugruppen als eigene Anleitungen anlegen</button>` : ''}`
      : '<div class="tiny muted">Noch keine Baugruppen.</div>'}
    ${S.meta.parent ? `<div class="tiny">Dieses Projekt ist eine Baugruppe aus „${esc(S.meta.parent.title || 'Hauptprojekt')}“. <button class="btn sm ghost" data-cad="unit-open" data-id="${S.meta.parent.id}">Hauptprojekt öffnen</button></div>` : ''}
  </div>`;
}

// ======================= Angefangene Projekte speichern / fortsetzen =======================
// Eigene IndexedDB (unabhängig von den Anleitungen): „sessions“ = Bearbeitungsstand (klein, wird laufend gesichert),
// „geom“ = Dreiecksnetze aller Teile als ein Blob (einmal nach dem Einlesen). So muss die STEP-Datei nicht neu gelesen werden.
const CDB = (() => {
  let db = null;
  const rq = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  const open = async () => db || (db = await new Promise((res, rej) => {
    const r = indexedDB.open('FunkwerkRecorderCAD', 1);
    r.onupgradeneeded = () => { const d = r.result; d.createObjectStore('sessions', { keyPath: 'id' }); d.createObjectStore('geom', { keyPath: 'id' }); };
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  }));
  const store = async (n, mode = 'readonly') => (await open()).transaction(n, mode).objectStore(n);
  return {
    all: async () => (await rq((await store('sessions')).getAll())).sort((a, b) => b.savedAt - a.savedAt),
    get: async (id) => rq((await store('sessions')).get(id)),
    put: async (rec) => rq((await store('sessions', 'readwrite')).put(rec)),
    geom: async (id) => rq((await store('geom')).get(id)),
    putGeom: async (rec) => rq((await store('geom', 'readwrite')).put(rec)),
    del: async (id) => { await rq((await store('sessions', 'readwrite')).delete(id)); await rq((await store('geom', 'readwrite')).delete(id)); },
  };
})();
let saveTimer = null, saveState = '';   // '' | 'saving' | 'saved' | 'error'
function snapshot() {
  const E = S.elec;
  return JSON.parse(JSON.stringify({
    meta: S.meta, bom: S.bom, match: S.match, boxVol: S.boxVol, sel: S.sel, warnings: S.warnings, loadInfo: S.loadInfo || null, detail: S.detail,
    contacts: [...S.contacts].map(([k, v]) => [k, [...v]]),
    steps: S.steps.map(({ _box, ...st }) => st),
    parts: S.parts.map(p => ({ id: p.id, name: p.name, asm: p.asm || [] })), units: S.units || [],
    elec: E ? Object.assign({}, E, { file: E.file ? { name: E.file.name } : null, busy: false }) : null,
  }));
}
async function saveNow() {
  if (!S.analyzed || !S.sessionId) return;
  clearTimeout(saveTimer); saveTimer = null;
  try {
    const old = await CDB.get(S.sessionId);
    await CDB.put({ id: S.sessionId, created: old?.created || Date.now(), savedAt: Date.now(), takenAt: S.takenAt || old?.takenAt || null, projectId: S.projectId || old?.projectId || null,
      title: S.meta.title, art: S.meta.art, stepName: S.stepName || '', stepSize: S.stepSize || 0, bomName: S.bomName || '', parentTitle: S.meta.parent ? S.meta.parent.title || '' : '',
      nParts: S.parts.length, nSteps: S.steps.length, state: snapshot() });
    setSaveState('saved');
  } catch (e) { console.error(e); setSaveState('error'); }
}
function scheduleSave() { if (!S.analyzed || !S.sessionId) return; setSaveState('saving'); clearTimeout(saveTimer); saveTimer = setTimeout(saveNow, 900); }
function setSaveState(v) {
  saveState = v; const el = ROOT && $('#cad-save', ROOT); if (!el) return;
  el.textContent = v === 'saving' ? 'Wird gespeichert …' : v === 'error' ? '⚠ Speichern fehlgeschlagen' : v === 'saved' ? '✓ Gespeichert' : '';
  el.classList.toggle('err', v === 'error');
}
// Nach dem Einlesen: neue Sitzung anlegen, Geometrie einmal sichern
async function createSession() {
  S.sessionId = 'c' + Date.now().toString(36) + rid(); S.takenAt = null; S.projectId = null;
  try { navigator.storage?.persist?.(); } catch (e) {}
  setSaveState('saving');
  try {
    const layout = [], chunks = [];
    for (const p of S.parts) {
      const pos = p.geom.getAttribute('position').array, nrm = p.geom.getAttribute('normal')?.array || new Float32Array(0), idx = p.geom.getIndex().array;
      layout.push([pos.length, nrm.length, idx.length]); chunks.push(pos, nrm, idx);
    }
    await CDB.putGeom({ id: S.sessionId, layout, blob: new Blob(chunks) });
    await saveNow();
    diag('Projekt gespeichert (kann später unter „Angefangene Projekte“ fortgesetzt werden)');
  } catch (e) { console.error(e); setSaveState('error'); toast('Projekt konnte nicht gespeichert werden: ' + (e.message || e)); }
}
async function resumeSession(id) {
  const stop = API?.busy ? API.busy('Projekt wird geöffnet …') : () => {};
  try {
    const rec = await CDB.get(id), g = await CDB.geom(id);
    if (!rec || !g) throw new Error('Gespeicherte Daten fehlen');
    const buf = await g.blob.arrayBuffer(); let off = 0;
    const take = (Ctor, n) => { const a = new Ctor(buf, off, n); off += n * 4; return a; };
    const st = rec.state;
    disposeScene(); initThree();
    S.parts = st.parts.map((p, i) => {
      const [np, nn, ni] = g.layout[i];
      const pos = take(Float32Array, np), nrm = take(Float32Array, nn), idx = take(Uint32Array, ni);
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      if (nn) geo.setAttribute('normal', new THREE.BufferAttribute(nrm, 3)); else geo.computeVertexNormals();
      geo.setIndex(new THREE.BufferAttribute(idx, 1)); geo.computeBoundingBox();
      return { id: p.id, name: p.name, clean: cleanName(p.name), asm: p.asm || [], geom: geo, box: geo.boundingBox.clone() };
    });
    stripAsm(); mergeInstanceNames();
    Object.assign(S.meta, st.meta);
    S.bom = st.bom; S.match = st.match || {}; S.boxVol = st.boxVol || []; S.warnings = st.warnings || []; S.loadInfo = st.loadInfo; S.detail = st.detail || 'auto';
    S.contacts = new Map((st.contacts || []).map(([k, v]) => [k, new Set(v)]));
    S.steps = st.steps; S.sel = Math.min(st.sel || 0, S.steps.length - 1);
    S.elec = st.elec || null;
    S.stepFile = null; S.bomFile = null; S.stepName = rec.stepName; S.stepSize = rec.stepSize; S.bomName = rec.bomName;
    S.sessionId = id; S.takenAt = rec.takenAt || null; S.projectId = rec.projectId || null; S.workerHasParts = false;
    S.units = st.units || [];
    if (S.steps.some(x => x.added)) { S.steps.forEach(x => { delete x.added; }); regenTexts(); }   // aus dem Hauptprojekt nachgereichte Schritte
    buildScene(); S.analyzed = true; thumbs.clear(); insTab = 'step';
    render(); histReset(); setSaveState('saved');
  } catch (e) { console.error(e); toast('Öffnen fehlgeschlagen: ' + (e.message || e)); }
  finally { stop(); }
}
// Arbeitsbereich schließen (Stand ist gespeichert) und zur Startseite
async function closeSession() {
  await saveNow();
  pickMode = null; disposeScene(); clearWires?.(); arrowGroup?.clear();
  Object.assign(S, { analyzed: false, parts: [], steps: [], sel: 0, bom: null, match: {}, contacts: new Map(), boxVol: [], warnings: [], elec: null,
    stepFile: null, bomFile: null, sessionId: null, takenAt: null, projectId: null, stepName: '', stepSize: 0, bomName: '' });
  S.meta = { title: '', art: '', upAxis: 'z', explode: true, ghost: false };
  thumbs.clear(); picked.clear(); hiddenParts.clear(); histReset(); render();
}
const fmtWhen = (t) => { const d = new Date(t), z = (n) => String(n).padStart(2, '0'); const today = new Date().toDateString() === d.toDateString();
  return (today ? 'heute' : `${z(d.getDate())}.${z(d.getMonth() + 1)}.${d.getFullYear()}`) + `, ${z(d.getHours())}:${z(d.getMinutes())} Uhr`; };
async function renderSessions() {
  const box = ROOT && $('#cad-sessions', ROOT); if (!box) return;
  let list = []; try { list = await CDB.all(); } catch (e) { box.innerHTML = ''; return; }
  if (!list.length) { box.innerHTML = ''; return; }
  box.innerHTML = `<div class="sect">Angefangene Projekte</div>
    <div class="card cad-sess">${list.map(r => `<div class="cad-sess-row">
      <div style="min-width:0"><b>${esc(r.title || r.stepName || 'Ohne Titel')}</b>${r.art ? ` <span class="tiny">${esc(r.art)}</span>` : ''}
        <div class="tiny">${r.nSteps} Schritte · ${r.nParts} Teile · zuletzt ${fmtWhen(r.savedAt)}${r.takenAt ? ' · <span class="chip" style="font-size:11px">übernommen</span>' : ''}</div>
        ${r.parentTitle ? `<div class="tiny" style="color:var(--brand)">🧩 Baugruppe aus „${esc(r.parentTitle)}“</div>` : r.stepName ? `<div class="tiny muted">${esc(r.stepName)}</div>` : ''}</div>
      <div class="row" style="gap:6px;flex-shrink:0"><button class="btn sm primary" data-cad="sess-open" data-id="${r.id}">Weiterarbeiten</button>
        <button class="btn sm ghost danger" data-cad="sess-del" data-id="${r.id}" aria-label="Löschen">🗑</button></div>
    </div>`).join('')}</div>`;
}
if (typeof window !== 'undefined') {
  const flush = () => { if (saveTimer) saveNow(); };
  window.addEventListener('pagehide', flush);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush(); });
}



// ======================= Schritte mit gleichem Werkzeug hervorheben / bündeln =======================
let toolHL = '';                 // hervorgehobenes Werkzeug (normalisiert)
const toolOff = new Set();       // hervorgehobene Schritte, die NICHT gebündelt werden sollen (uid)
const toolKey = (t) => norm(t).replace(/\s+/g, ' ');
function toolsOf(st) { return String(st.tools || '').split(/[,;\n]/).map(x => x.trim()).filter(Boolean); }
function toolIndex() {
  const m = new Map();
  S.steps.forEach((st, i) => { for (const t of toolsOf(st)) { const k = toolKey(t); if (!k) continue; if (!m.has(k)) m.set(k, { name: t, idx: [] }); if (!m.get(k).idx.includes(i)) m.get(k).idx.push(i); } });
  return [...m.entries()].map(([k, v]) => ({ k, ...v })).sort((a, b) => b.idx.length - a.idx.length || a.name.localeCompare(b.name, 'de'));
}
const hasTool = (st, k) => toolsOf(st).some(t => toolKey(t) === k);
function toolBar() {
  const list = toolIndex().filter(t => t.idx.length > 1);
  if (!list.length && !toolHL) return '';
  const cur = list.find(t => t.k === toolHL);
  const chosen = cur ? cur.idx.filter(i => !toolOff.has(S.steps[i].uid)) : [];
  const together = chosen.length > 1 && chosen.every((v, j) => !j || v === chosen[j - 1] + 1);
  return `<div class="cad-toolbar">
    <label class="tiny" for="cad-toolhl">🔧 Gleiches Werkzeug hervorheben</label>
    <select id="cad-toolhl"><option value="">— aus —</option>${list.map(t => `<option value="${esc(t.k)}" ${t.k === toolHL ? 'selected' : ''}>${esc(t.name)} (${t.idx.length} Schritte)</option>`).join('')}</select>
    ${cur ? `<div class="tiny" style="margin-top:4px">Schritte ${cur.idx.map(i => i + 1).join(', ')}${together ? ' – liegen bereits nacheinander' : ''}. Häkchen entfernen, um einzelne auszulassen.</div>
      <button class="btn sm primary block" data-cad="toolbundle" style="margin-top:6px" ${chosen.length > 1 && !together ? '' : 'disabled'}>Nacheinander anordnen (${chosen.length})</button>` : ''}
  </div>`;
}
// Ausgewählte Schritte hinter den ersten von ihnen rücken (Reihenfolge untereinander bleibt)
function bundleTool() {
  const idx = toolIndex().find(t => t.k === toolHL)?.idx.filter(i => !toolOff.has(S.steps[i].uid)) || [];
  if (idx.length < 2) return;
  const keepSel = S.steps[S.sel]?.uid;
  const moving = idx.slice(1).map(i => S.steps[i]);
  const anchor = S.steps[idx[0]];
  S.steps = S.steps.filter(st => !moving.includes(st));
  S.steps.splice(S.steps.indexOf(anchor) + 1, 0, ...moving);
  S.sel = Math.max(0, S.steps.findIndex(st => st.uid === keepSel));
  const a = S.steps.indexOf(anchor) + 1, b = a + moving.length;
  afterChange();
  toast(`${idx.length} Schritte mit „${toolIndex().find(t => t.k === toolHL)?.name || 'Werkzeug'}“ jetzt nacheinander: Schritte ${a}–${b}. Montagereihenfolge bitte prüfen.`, 'Rückgängig', () => undo());
}


// ======================= Mehrere Schritte wählen (Strg/Umschalt + Klick) und gebündelt verschieben =======================
const stepSel = new Set();       // uids
function clickStep(i, e) {
  const st = S.steps[i]; if (!st) return;
  if (e.ctrlKey || e.metaKey) {
    if (!stepSel.size && S.steps[S.sel]) stepSel.add(S.steps[S.sel].uid);
    if (stepSel.has(st.uid)) stepSel.delete(st.uid); else stepSel.add(st.uid);
    return markSteps();
  }
  if (e.shiftKey) {
    const a = Math.min(S.sel, i), b = Math.max(S.sel, i);
    stepSel.clear(); for (let k = a; k <= b; k++) stepSel.add(S.steps[k].uid);
    return markSteps();
  }
  if (stepSel.size) { stepSel.clear(); markSteps(); }
  select(i);
}
function selIdx() { return S.steps.map((s, i) => stepSel.has(s.uid) ? i : -1).filter(i => i >= 0); }
function markSteps() {
  [...stepSel].forEach(u => { if (!S.steps.some(s => s.uid === u)) stepSel.delete(u); });
  $$('.cad-step', ROOT).forEach(li => li.classList.toggle('multi', stepSel.has(li.dataset.uid)));
  const bar = ROOT && $('#cad-multibar', ROOT); if (bar) bar.outerHTML = multiBar(); else if (stepSel.size > 1) $('#cad-list', ROOT)?.insertAdjacentHTML('afterbegin', multiBar());
}
function multiBar() {
  const idx = selIdx();
  if (idx.length < 2) return '<div id="cad-multibar" hidden></div>';
  const cut = (t) => t.length > 26 ? t.slice(0, 25) + '…' : t;
  const baseFirst = S.steps[0]?.kind === 'base';
  return `<div id="cad-multibar" class="cad-multibar">
    <b>${idx.length} Schritte gewählt</b> <span class="tiny">(${idx.map(i => i + 1).join(', ')})</span>
    <div class="row" style="gap:6px;flex-wrap:nowrap"><select id="cad-multi-to" aria-label="Verschieben nach" style="flex:1;min-width:0">
      <option value="start">an den Anfang${baseFirst ? ' (nach dem Grundteil)' : ''}</option>
      <option value="end">ans Ende</option>
      <optgroup label="direkt nach Schritt …">${S.steps.map((s, i) => stepSel.has(s.uid) ? '' : `<option value="after:${s.uid}">nach ${i + 1} – ${esc(cut(s.title || ''))}</option>`).join('')}</optgroup>
    </select><button class="btn sm primary" data-cad="multimove">Verschieben</button></div>
    <div class="row" style="gap:6px;flex-wrap:wrap"><button class="btn sm" data-cad="multimerge" title="Alle Teile der gewählten Schritte in einen Schritt">Zusammenfassen</button><button class="btn sm" data-cad="multiunit" title="Neue Baugruppe bilden oder zu einer bestehenden hinzufügen">📦 Baugruppe …</button><button class="btn sm ghost" data-cad="multiclear">Aufheben</button></div>
    <span class="tiny muted">Strg+Klick: dazu/weg · Umschalt+Klick: Bereich · gemeinsam ziehbar</span>
  </div>`;
}
// where: 'start' | 'end' | 'after:<uid>' | 'before:<uid>'
function moveStepsTo(where) {
  const moving = S.steps.filter(s => stepSel.has(s.uid)); if (!moving.length) return;
  const rest = S.steps.filter(s => !stepSel.has(s.uid));
  let at;
  if (where === 'start') at = rest[0]?.kind === 'base' ? 1 : 0;
  else if (where === 'end') at = rest.length;
  else { const [k, u] = where.split(':'); const j = rest.findIndex(s => s.uid === u); if (j < 0) return; at = k === 'after' ? j + 1 : j; }
  rest.splice(at, 0, ...moving); S.steps = rest;
  S.sel = S.steps.indexOf(moving[0]);
  afterChange();
  toast(`${moving.length} Schritte verschoben → jetzt Schritte ${at + 1}–${at + moving.length}`, 'Rückgängig', () => undo());
}
function mergeSelected() {
  const moving = S.steps.filter(s => stepSel.has(s.uid) && s.kind !== 'wire'); if (moving.length < 2) return toast('Verdrahtungsschritte lassen sich nicht zusammenfassen');
  const first = moving[0];
  moving.slice(1).forEach(s => { first.parts.push(...s.parts); s.parts = []; });
  first.auto = true; stepSel.clear(); S.sel = S.steps.indexOf(first);
  afterChange();
  toast(`${moving.length} Schritte zu Schritt ${S.sel + 1} zusammengefasst`, 'Rückgängig', () => undo());
}

// ======================= Rückgängig / Wiederholen =======================
// Nach jeder Änderung wird der Bearbeitungsstand (Schritte, Auswahl, Verdrahtung) verglichen und bei Abweichung gemerkt.
const HIST = { undo: [], redo: [], last: null };
function histState() {
  const E = S.elec;
  return JSON.stringify({ steps: S.steps.map(({ _box, ...st }) => st), sel: S.sel, meta: { explode: S.meta.explode, upAxis: S.meta.upAxis, userUnits: S.meta.userUnits || [] }, units: S.units || [],
    elec: E ? { conns: E.conns, map: E.map } : null });
}
function histReset() { HIST.undo = []; HIST.redo = []; HIST.last = S.analyzed ? histState() : null; updateUndoBtns(); }
function histTrack() {
  if (!S.analyzed) return;
  const now = histState(); if (HIST.last === null) { HIST.last = now; return; }
  if (now === HIST.last) return;
  // nur die Auswahl gewechselt? kein eigener Rückgängig-Schritt
  const strip = (j) => j.replace(/"sel":\d+,/, '');
  if (strip(now) === strip(HIST.last)) { HIST.last = now; return; }
  HIST.undo.push(HIST.last); if (HIST.undo.length > 60) HIST.undo.shift();
  HIST.redo = []; HIST.last = now; updateUndoBtns();
}
function histApply(json) {
  const st = JSON.parse(json);
  const before = new Map(S.steps.map(x => [x.uid, JSON.stringify(Object.assign({}, x, { _box: undefined }))]));
  S.steps = st.steps; S.sel = Math.min(st.sel, S.steps.length - 1);
  Object.assign(S.meta, st.meta); if (st.units) S.units = st.units;
  if (st.elec) { const E = elecInit(); E.conns = st.elec.conns; E.map = st.elec.map; }
  S.steps.forEach(x => { if (before.get(x.uid) !== JSON.stringify(Object.assign({}, x, { _box: undefined }))) thumbs.delete(x.uid); });
  HIST.last = json; pickMode = null; picked.clear();
  renderWork(); scheduleThumbs(); scheduleSave(); updateUndoBtns();
}
function undo() { histTrack(); if (!HIST.undo.length) return toast('Nichts zum Rückgängigmachen'); HIST.redo.push(HIST.last); histApply(HIST.undo.pop()); toast('Rückgängig gemacht'); }
function redo() { if (!HIST.redo.length) return; HIST.undo.push(HIST.last); histApply(HIST.redo.pop()); toast('Wiederhergestellt'); }
function updateUndoBtns() {
  const u = ROOT && $('[data-cad="undo"]', ROOT), r = ROOT && $('[data-cad="redo"]', ROOT);
  if (u) u.disabled = !HIST.undo.length; if (r) r.disabled = !HIST.redo.length;
}

// ======================= Texte =======================
const DIRWORD = {
  z: ['von rechts', 'von links', 'von hinten', 'von vorne', 'von oben', 'von unten'],
  y: ['von rechts', 'von links', 'von oben', 'von unten', 'von vorne', 'von hinten'],
};
function stepGroups(step) {
  const m = new Map();
  for (const id of step.parts) {
    const p = S.parts[id]; const k = groupOf(p);
    if (!m.has(k)) m.set(k, { label: labelOf(p), bom: bomOf(p), ids: [] });
    m.get(k).ids.push(id);
  }
  return [...m.values()];
}

// Materialzeilen eines Schritts für die Anleitung. Bei Unterbaugruppen erscheint standardmäßig nur die Baugruppe selbst
// (eine Zeile), ihre Einzelteile sind ausgeblendet; bei Blech + Einpressteilen sind die Einpressteile ausgeblendet.
// Jede Zeile lässt sich ein-/ausblenden (st.matVis[key]).
function bomByName(name) {
  if (!S.bom || !name) return null; let bi = -1, bs = 0;
  S.bom.rows.forEach((b, i) => { const sc = scoreMatch(name, b); if (sc > bs) { bs = sc; bi = i; } });
  return bs >= 50 ? S.bom.rows[bi] : null;
}
function stepMaterials(st) {
  const groups = stepGroups(st), rows = [], hideIds = new Set();
  const units = (S.units || []).filter(g => st.parts.includes(g.main));
  const subs = new Map();
  for (const g of units) {
    if (g.kind === 'sub' || g.kind === 'user') { g.ids.forEach(id => hideIds.add(id)); const k = 'unit:' + norm(g.name); if (!subs.has(k)) subs.set(k, { key: k, label: g.name, bom: g.art ? { art: g.art, name: g.name } : bomByName(g.name), ids: [], unit: true }); subs.get(k).ids.push(g.main); }
    else g.ids.forEach(id => { if (id !== g.main) hideIds.add(id); });
  }
  for (const u of subs.values()) rows.push(Object.assign(u, { qty: u.ids.length, def: true }));
  for (const g of groups) rows.push(Object.assign(g, { key: groupOf(S.parts[g.ids[0]]), qty: g.ids.length, def: !g.ids.every(id => hideIds.has(id)) }));
  rows.forEach(r => { const v = st.matVis && st.matVis[r.key]; r.show = v === undefined ? r.def : v; });
  return rows;
}
function placedBefore(si) { const s = new Set(); for (let i = 0; i < si; i++) S.steps[i].parts.forEach(p => s.add(p)); return s; }
function targetOf(si) {
  const placed = placedBefore(si); const st = S.steps[si];
  let best = null, bv = -1;
  for (const id of st.parts) for (const c of S.contacts.get(id) || []) {
    if (!placed.has(c)) continue;
    const v = (S.boxVol[c] || 0) * (RX_FAST.test(labelOf(S.parts[c])) ? 0.001 : 1);
    if (v > bv) { bv = v; best = c; }
  }
  if (best === null && si > 0) best = S.steps[0].parts[0];
  return best === null || best === undefined ? null : labelOf(S.parts[best]);
}
const qtyLabel = (g) => (g.ids.length > 1 ? g.ids.length + '× ' : '') + g.label;
function toolsFor(label) {
  const t = [];
  const tx = label.match(/\bT[XB]?\s?(\d{1,2})\b/i); if (tx && /tx|torx/i.test(label)) t.push('Torx TX' + tx[1]);
  if (/\bisk\b|innensechskant|inbus/i.test(label)) { const m = label.match(/M(\d+)/i); const sw = { 3: 2.5, 4: 3, 5: 4, 6: 5, 8: 6, 10: 8 }[m?.[1]]; t.push('Inbus' + (sw ? ' ' + sw : '')); }
  if (/sechskant|\bsk\b|din ?933|iso ?4017/i.test(label) && !/innen/i.test(label)) { const m = label.match(/M(\d+)/i); const sw = { 4: 7, 5: 8, 6: 10, 8: 13, 10: 16, 12: 18 }[m?.[1]]; t.push('Maulschlüssel' + (sw ? ' SW ' + sw : '')); }
  if (/kreuz|ph\d|pz\d/i.test(label)) t.push('Kreuzschlitz');
  return t;
}
function genText(si) {
  if (S.steps[si].kind === 'wire') return genWireText(S.steps[si]);
  const st = S.steps[si]; const groups = stepGroups(st);
  const dirW = st.dir >= 0 ? DIRWORD[S.meta.upAxis][st.dir] : '';
  const tgt = targetOf(si) || 'Baugruppe';
  const g = (st.main !== undefined && groups.find(x => x.ids.includes(st.main))) || groups[0]; const L = g.label; const q = qtyLabel(g);
  let title, lines = [], tools = [];
  if (st.unit && st.kind !== 'base') {
    title = 'Baugruppe ' + st.unit + ' montieren';
    lines = ['Vormontierte Baugruppe ' + st.unit + ' ' + dirW + ' an ' + tgt + ' ansetzen', 'Wie abgebildet ausrichten und befestigen'];
  } else if (st.kind === 'base') {
    title = L + ' bereitlegen';
    lines = [L + ' als Grundteil bereitlegen', 'Wie abgebildet ausrichten'];
  } else if (st.kind === 'sub' && st.parts.length >= 2) {
    const ids = st.parts.slice().sort((a, b) => (S.boxVol[b] || 0) - (S.boxVol[a] || 0));
    const A = labelOf(S.parts[ids[0]]), B = labelOf(S.parts[ids[1]]);
    title = 'Vormontage: ' + B + ' in ' + A;
    lines = [B + ' in ' + A + ' einsetzen', 'Vormontierte Einheit ' + dirW + ' an ' + tgt + ' ansetzen'];
  } else if (/schraube|bolzen/i.test(L)) {
    title = (g.ids.length > 1 ? g.ids.length + '× ' : '') + 'Schraube ' + (L.match(/M\d+(?:[x×]\d+)?/i)?.[0] || '') + ' einschrauben';
    lines = [q + ' ' + dirW + ' einsetzen', 'Einschrauben und festziehen'];
    tools = toolsFor(L);
  } else if (/mutter/i.test(L)) { title = q + ' aufschrauben'; lines = [q + ' aufschrauben und festziehen']; tools = toolsFor(L); }
  else if (/scheibe/i.test(L)) { title = q + ' auflegen'; lines = [q + ' ' + dirW + ' auflegen']; }
  else if (/schelle/i.test(L)) { title = q + ' montieren'; lines = [q + ' auf ' + tgt + ' schieben', 'Wie abgebildet positionieren und festziehen']; }
  else if (/niet/i.test(L)) { title = q + ' setzen'; lines = [q + ' ' + dirW + ' setzen']; tools = ['Nietzange']; }
  else if (/clip|klammer/i.test(L)) { title = q + ' aufclipsen'; lines = [q + ' ' + dirW + ' an ' + tgt + ' aufclipsen', 'Einrasten prüfen']; }
  else if (/kabelbinder/i.test(L)) { title = q + ' anbringen'; lines = [q + ' anbringen und festziehen', 'Überstand abschneiden']; tools = ['Seitenschneider']; }
  else if (/dichtung|o-ring/i.test(L)) { title = L + ' anlegen'; lines = [q + ' ' + dirW + ' an ' + tgt + ' anlegen', 'Auf vollflächige, verdrehfreie Auflage achten']; }
  else if (/schlauch/i.test(L)) { title = L + ' aufschieben'; lines = [q + ' ' + dirW + ' auf ' + tgt + ' aufschieben', 'Sitz wie abgebildet prüfen']; }
  else if (/schild|aufkleber|etikett|label|typenschild/i.test(L)) { title = L + ' aufkleben'; lines = ['Klebefläche auf ' + tgt + ' reinigen', q + ' an der abgebildeten Position aufkleben']; }
  else if (/luefter|lüfter|ventilator/i.test(L)) { title = L + ' einsetzen'; lines = [q + ' ' + dirW + ' an ' + tgt + ' einsetzen', 'Luftrichtung und Kabelabgang beachten']; }
  else if (/gitter|deckel|abdeckung|haube|blende/i.test(L)) { title = L + ' aufsetzen'; lines = [q + ' ' + dirW + ' auf ' + tgt + ' aufsetzen']; }
  else if (/kabel|leitung|litze/i.test(L)) { title = L + ' verlegen'; lines = [q + ' wie abgebildet verlegen und anschließen']; }
  else if (/stecker|buchse/i.test(L)) { title = L + ' stecken'; lines = [q + ' ' + dirW + ' stecken, bis er einrastet']; }
  else { title = L + ' montieren'; lines = [q + ' ' + dirW + ' an ' + tgt + ' ansetzen und montieren']; }
  if (groups.length > 1 && st.kind !== 'sub') lines.push('Zusätzlich: ' + groups.slice(1).map(qtyLabel).join(', '));
  const clean = (x) => x.replace(/\s+/g, ' ').trim();
  return { title: clean(title), text: lines.map(clean).join('\n'), tools: tools.join(', '), note: groups.map(x => x.bom?.note).filter(Boolean).join(' ') };
}
function regenTexts() {
  S.steps.forEach((st, i) => {
    if (!st.auto) return;
    const g = genText(i); st.title = g.title; st.text = g.text;
    if (!st.toolsEdited) st.tools = g.tools;
    if (!st.noteEdited && g.note) st.note = g.note;
  });
}

// ======================= 3D =======================
let renderer, scene, camera, controls, offCamera, arrowGroup, mats, arrowMat, gpuLost = false, loopStarted = false;
const meshes = [], ghostMeshes = [];
const modelBox = new THREE.Box3();
let needRender = true, downAt = null, resizeObs = null;
const VIEWER_BG = '#eceef1';
function initThree() {
  if (renderer) return;
  renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setClearColor(new THREE.Color(VIEWER_BG));
  scene = new THREE.Scene();
  camera = new THREE.PerspectiveCamera(30, 1, 1, 100000); scene.add(camera);
  scene.add(new THREE.HemisphereLight(0xffffff, 0x6a7580, 1.7));
  const d1 = new THREE.DirectionalLight(0xffffff, 1.6); d1.position.set(0.6, 0.9, 1); camera.add(d1);
  const d2 = new THREE.DirectionalLight(0xffffff, 0.6); d2.position.set(-1, -0.4, 0.3); camera.add(d2);
  controls = new OrbitControls(camera, renderer.domElement);
  if (window.CAD_DEBUG) Object.assign(window.CAD_DEBUG, { camera, controls });
  controls.enableDamping = true; controls.dampingFactor = 0.12;
  // Eigenes, weiches Zoomen zum Mauszeiger (wie in CAD-Programmen) statt stufenweise zur Bildmitte
  // (Zwei-Finger-Zoom auf dem Tablet bleibt bei OrbitControls; nur das Mausrad wird hier abgefangen)
  renderer.domElement.addEventListener('wheel', onZoomWheel, { passive: false, capture: true });
  ['pointerdown', 'pointermove'].forEach(t => renderer.domElement.addEventListener(t, e => { if (t === 'pointerdown' || e.buttons) lastInteract = performance.now(); }));
  controls.addEventListener('change', () => { needRender = true; });
  arrowGroup = new THREE.Group(); scene.add(arrowGroup);
  mats = {
    placed: new THREE.MeshStandardMaterial({ color: 0xb4bcc5, metalness: 0.15, roughness: 0.62 }),
    base: new THREE.MeshStandardMaterial({ color: 0x96a1ad, metalness: 0.2, roughness: 0.55 }),
    newp: new THREE.MeshStandardMaterial({ color: 0xe8590c, metalness: 0.05, roughness: 0.5, emissive: 0x3a1200 }),
    newGhost: new THREE.MeshBasicMaterial({ color: 0xe8590c, transparent: true, opacity: 0.18, depthWrite: false }),
    ghost: new THREE.MeshBasicMaterial({ color: 0x8a96a3, transparent: true, opacity: 0.08, depthWrite: false }),
    faint: new THREE.MeshBasicMaterial({ color: 0xaab3bd, transparent: true, opacity: 0.07, depthWrite: false }),
    src: new THREE.MeshStandardMaterial({ color: 0x2f9e44, metalness: 0.05, roughness: 0.5, emissive: 0x0b2a12 }),
    dst: new THREE.MeshStandardMaterial({ color: 0x1971c2, metalness: 0.05, roughness: 0.5, emissive: 0x061a33 }),
    pick: new THREE.MeshStandardMaterial({ color: 0xffd43b, metalness: 0.05, roughness: 0.45, emissive: 0x5c4a00 }),
    hover: new THREE.MeshStandardMaterial({ color: 0x22b8cf, metalness: 0.05, roughness: 0.45, emissive: 0x0b3d45 }),
    dim: new THREE.MeshStandardMaterial({ color: 0xc9cfd6, metalness: 0.1, roughness: 0.7, transparent: true, opacity: 0.55, depthWrite: false }),
  };
  arrowMat = new THREE.MeshStandardMaterial({ color: new THREE.Color(ARROW), roughness: 0.45, emissive: 0x06223f });
  renderer.domElement.addEventListener('pointerdown', e => { downAt = [e.clientX, e.clientY]; });
  renderer.domElement.addEventListener('pointerdown', wirePointerDown);
  renderer.domElement.addEventListener('pointermove', wirePointerMove);
  renderer.domElement.addEventListener('pointerup', wirePointerUp);
  renderer.domElement.addEventListener('pointerleave', () => { if (!wireDrag && hoverDot?.visible) showHoverDot(null); });
  renderer.domElement.addEventListener('pointerup', onPick);
  renderer.domElement.addEventListener('pointermove', onHoverMove);
  renderer.domElement.addEventListener('pointerleave', () => hoverOff());
  renderer.domElement.addEventListener('pointerdown', () => hoverOff());
  renderer.domElement.addEventListener('wheel', () => hoverOff(), { passive: true });
  renderer.domElement.addEventListener('dblclick', e => {
    if (pickMode || !S.analyzed) return;
    const r = renderer.domElement.getBoundingClientRect();
    const v = new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    const rc = new THREE.Raycaster(); rc.setFromCamera(v, camera);
    const hits = rc.intersectObjects(meshes.filter(m => m.visible && m.material !== mats.faint), false);
    const hit = hits.find(h => h.object.material !== mats.ghost) || hits[0]; if (!hit) return;
    const i = S.steps.findIndex(st => st.parts.includes(hit.object.userData.id));
    if (i < 0) return toast('Dieses Teil ist in keinem Arbeitsschritt');
    picked.clear(); renderPickBox(); select(i); toast(`Schritt ${i + 1}: ${S.steps[i].title || ''}`);
  });
  // Grafikspeicher knapp? Statt leerer Bilder einen verständlichen Hinweis zeigen
  renderer.domElement.addEventListener('webglcontextlost', e => { e.preventDefault(); gpuLost = true; diag('Grafikspeicher: Zeichenfläche verloren (webglcontextlost)'); showGpuHint(); });
  diag('3D gestartet: ' + gpuInfo());
  renderer.domElement.addEventListener('webglcontextrestored', () => { gpuLost = false; needRender = true; thumbs.clear(); scheduleThumbs(); });
  offCamera = new THREE.PerspectiveCamera(30, 1, 1, 100000); scene.add(offCamera);
  offCamera.add(d1.clone()); offCamera.add(d2.clone());
  if (loopStarted) return; loopStarted = true;
  const loop = () => {
    requestAnimationFrame(loop);
    if (!renderer || gpuLost || !renderer.domElement.isConnected) return;
    if (!Number.isFinite(camera.position.x + camera.position.y + camera.position.z + controls.target.x + controls.target.y + controls.target.z)) {
      const st = S.steps?.[S.sel]; if (st) { if (st.cam) st.cam = null; try { setCam(camera, autoCam(S.sel, camera, viewAspect()), controls); } catch (e) { } }   // kaputte Kamera reparieren
    }
    zoomStep();
    if (controls.update() || needRender) { needRender = false; if (wireStepShown()) layoutWireLabels(camera); renderer.render(scene, camera); }
  };
  loop();
}
// ---- weiches Zoomen ----
let zoomLeft = 0, zoomNdc = new THREE.Vector2(), lastInteract = 0;
function onZoomWheel(e) {
  if (!camera || wireDrag) return;
  e.preventDefault(); e.stopImmediatePropagation(); lastInteract = performance.now();
  let d = e.deltaY * (e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? 400 : 1);
  d = Math.max(-300, Math.min(300, d));
  zoomLeft += -d * (e.ctrlKey ? 0.006 : 0.0016);        // log-Faktor; Touchpad-Zoomgeste (Strg) etwas kräftiger
  zoomLeft = Math.max(-3, Math.min(3, zoomLeft));
  const r = renderer.domElement.getBoundingClientRect();
  zoomNdc.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
}
function zoomStep() {
  if (Math.abs(zoomLeft) < 1e-4) { zoomLeft = 0; return; }
  const part = Math.abs(zoomLeft) < 0.004 ? zoomLeft : zoomLeft * 0.3;   // weich ausrollen
  zoomLeft -= part;
  const s = Math.exp(-part);                                  // < 1 = näher heran
  const tgt = controls.target, pos = camera.position, dist = pos.distanceTo(tgt);
  const diag = modelBox ? modelBox.getSize(new THREE.Vector3()).length() || 100 : 100;
  const nd = dist * s; if ((s < 1 && nd < diag * 0.0004) || (s > 1 && nd > diag * 25)) { zoomLeft = 0; return; }
  // Punkt unter dem Mauszeiger auf der Ebene durch das Drehzentrum – bleibt beim Zoomen an Ort und Stelle
  const rc = new THREE.Raycaster(); rc.setFromCamera(zoomNdc, camera);
  const n = camera.getWorldDirection(new THREE.Vector3()), P = new THREE.Vector3();
  if (!rc.ray.intersectPlane(new THREE.Plane().setFromNormalAndCoplanarPoint(n, tgt), P)) P.copy(tgt);
  pos.sub(P).multiplyScalar(s).add(P); tgt.sub(P).multiplyScalar(s).add(P);
  const d2 = pos.distanceTo(tgt); camera.near = Math.max(d2 / 200, diag * 1e-5); camera.far = Math.max(d2 * 20, diag * 4); camera.updateProjectionMatrix();
  needRender = true;
}
function attachViewer(el) {
  initThree();
  el.prepend(renderer.domElement);
  // Mausrad über Schildern/Boxen im 3D-Fenster (Auswahlbox, Legende, Titel …) trotzdem zum Zoomen nutzen,
  // außer die Box kann selbst noch in diese Richtung scrollen
  if (!el._wheelFwd) { el._wheelFwd = true; el.addEventListener('wheel', e => {
    if (e.target === renderer.domElement || e._fwd) return;
    for (let n = e.target; n && n !== el; n = n.parentElement) {
      if (n.scrollHeight > n.clientHeight + 1 && /(auto|scroll)/.test(getComputedStyle(n).overflowY)) {
        if ((e.deltaY < 0 && n.scrollTop > 0) || (e.deltaY > 0 && n.scrollTop + n.clientHeight < n.scrollHeight - 1)) return;
      }
      if (n.tagName === 'SELECT' || n.tagName === 'TEXTAREA') return;
    }
    e.preventDefault();
    const f = new WheelEvent('wheel', { deltaX: e.deltaX, deltaY: e.deltaY, deltaMode: e.deltaMode, clientX: e.clientX, clientY: e.clientY, ctrlKey: e.ctrlKey, buttons: e.buttons, bubbles: false, cancelable: true });
    f._fwd = true; renderer.domElement.dispatchEvent(f);
  }, { passive: false }); }
  resizeObs?.disconnect();
  resizeObs = new ResizeObserver(() => {
    const w = el.clientWidth, h = el.clientHeight; if (!w || !h) return;
    renderer.setSize(w, h, false); camera.aspect = w / h; camera.updateProjectionMatrix(); needRender = true; placeFrame();
  });
  resizeObs.observe(el);
}
function disposeScene() {
  for (const m of meshes) scene?.remove(m);
  for (const m of ghostMeshes) scene?.remove(m);
  S.parts.forEach(p => p.geom?.dispose());
  meshes.length = 0; ghostMeshes.length = 0;
}
function buildScene() {
  initThree();
  modelBox.makeEmpty();
  for (const p of S.parts) {
    const m = new THREE.Mesh(p.geom, mats.placed); m.userData.id = p.id; scene.add(m); meshes.push(m);
    const g = new THREE.Mesh(p.geom, mats.newGhost); g.visible = false; g.renderOrder = 2; scene.add(g); ghostMeshes.push(g);
    modelBox.union(p.box);
  }
  setUp();
}
function setUp() {
  const up = S.meta.upAxis === 'y' ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(0, 0, 1);
  camera.up.copy(up); offCamera.up.copy(up);
}
const DIRV = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]].map(a => new THREE.Vector3(...a));
const isoDir = () => S.meta.upAxis === 'y' ? new THREE.Vector3(1, 0.9, 1.25).normalize() : new THREE.Vector3(1, -1.25, 0.9).normalize();
function partsBox(ids) { const b = new THREE.Box3(); ids.forEach(id => b.union(S.parts[id].box)); return b; }
// Bild eines Schritts: mit Pfeil (Teil vor der Einbaulage) oder eingebaut. Ohne eigene Wahl gilt der Schalter „Explosion“.
const showsArrow = (st) => st.view ? (st.view === 'explode' || st.view === 'fan') : S.meta.explode;
function explodeLen(st) {
  const sz = partsBox(st.parts).getSize(new THREE.Vector3());
  const along = st.dir >= 0 ? [sz.x, sz.y, sz.z][st.dir >> 1] : sz.length() * 0.5;
  const diag = modelBox.getSize(new THREE.Vector3()).length();
  return Math.min(Math.max(along * 1.3, diag * 0.06, 15), diag * 0.35);
}
function explodeOffset(si) {
  const st = S.steps[si]; if (!showsArrow(st) || st.view === 'fan' || st.kind === 'base' || st.dir < 0) return null;
  return DIRV[st.dir].clone().multiplyScalar(explodeLen(st));
}
// Explosionszeichnung eines Schritts: Komponenten einzeln aufgefächert. Baugruppen bleiben zusammen;
// Teile auf gleicher Höhe (in Montagerichtung) rücken gleich weit, weiter außen liegende weiter.
function fanGroups(st) {
  const done = new Set(), out = [];
  for (const g of (S.units || [])) if (g.ids.length && g.ids.every(id => st.parts.includes(id))) { out.push(g.ids.slice()); g.ids.forEach(id => done.add(id)); }
  st.parts.forEach(id => { if (!done.has(id)) out.push([id]); });
  return out;
}
function partOffsets(si) {
  const st = S.steps[si]; if (!st || st.kind === 'base' || st.kind === 'wire') return null;
  if (st.view !== 'fan') { const off = explodeOffset(si); return off ? { offs: new Map(st.parts.map(id => [id, off])), main: off, lines: false } : null; }
  const groups = fanGroups(st); if (groups.length < 2 && st.dir < 0) return null;
  const diag = modelBox.getSize(new THREE.Vector3()).length(), offs = new Map(), L0 = explodeLen(st);
  if (st.dir >= 0) {
    const d = DIRV[st.dir];
    // Reihenfolge aus der Geometrie: liegt Komponente X in Montagerichtung über Y (z. B. Schraubenkopf über dem Blech),
    // muss X zuerst ab → X wird weiter herausgerückt. Ebene = längste Kette solcher „liegt über“-Beziehungen.
    const lv = fanLevels(st, groups, st.dir);
    const levels = [];
    groups.forEach((ids, i) => { const b = partsBox(ids), sz = b.getSize(new THREE.Vector3());
      const ext = Math.abs(sz.x * d.x) + Math.abs(sz.y * d.y) + Math.abs(sz.z * d.z);
      (levels[lv[i]] = levels[lv[i]] || { ext: 0, items: [] }).items.push(ids); levels[lv[i]].ext = Math.max(levels[lv[i]].ext, ext); });
    let dist = L0 * 0.6; let prev = null;
    levels.forEach(L => { if (!L) return; if (prev) dist += Math.max(prev.ext, L.ext) * 0.9 + diag * 0.02; L.items.forEach(ids => ids.forEach(id => offs.set(id, d.clone().multiplyScalar(dist)))); prev = L; });
    return { offs, main: d.clone().multiplyScalar(dist), lines: true };
  }
  // ohne Montagerichtung: sternförmig vom Mittelpunkt des Schritts nach außen
  const cAll = partsBox(st.parts).getCenter(new THREE.Vector3());
  groups.forEach((ids, k) => { const v = partsBox(ids).getCenter(new THREE.Vector3()).sub(cAll);
    if (v.lengthSq() < 1e-6) v.copy(S.meta.upAxis === 'y' ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(0, 0, 1)).multiplyScalar(k + 1);
    v.normalize().multiplyScalar(L0 * 0.8); ids.forEach(id => offs.set(id, v.clone())); });
  return { offs, main: null, lines: true };
}
// „X liegt über Y“: in der Säule über Y (quer zur Montagerichtung gerastert) gibt es Punkte von X oberhalb von Y.
const fanCache = new Map();
function fanLevels(st, groups, dir) {
  const key = dir + '|' + groups.map(g => g.join(',')).join(';');
  if (fanCache.has(key)) return fanCache.get(key);
  const n = groups.length, ax = dir >> 1, sg = dir % 2 === 0 ? 1 : -1, u = (ax + 1) % 3, v = (ax + 2) % 3;
  const K = ['x', 'y', 'z'];
  const boxes = groups.map(ids => partsBox(ids));
  const hMin = boxes.map(bx => sg > 0 ? bx.min[K[ax]] : -bx.max[K[ax]]), hMax = boxes.map(bx => sg > 0 ? bx.max[K[ax]] : -bx.min[K[ax]]);
  const lv = new Array(n).fill(0);
  if (n > 400) {                                  // sehr viele Komponenten: nur nach Lage in Montagerichtung staffeln
    const ord = [...Array(n).keys()].sort((x, y) => hMin[x] - hMin[y]); let l = 0, top = -Infinity;
    for (const i of ord) { if (hMin[i] > top) { if (top > -Infinity) l++; top = hMax[i]; } else top = Math.max(top, hMax[i]); lv[i] = l; }
  } else {
    // Raster quer zur Montagerichtung über den ganzen Schritt (fest begrenzt → begrenzter Aufwand)
    const all = new THREE.Box3(); boxes.forEach(bx => all.union(bx));
    const R = 128, u0 = all.min[K[u]], v0 = all.min[K[v]];
    const cu = Math.max((all.max[K[u]] - u0) / R, 1e-6), cv = Math.max((all.max[K[v]] - v0) / R, 1e-6);
    const tol = Math.max(all.getSize(new THREE.Vector3()).length() * 0.003, 0.05);
    const cl = (x) => x < 0 ? 0 : x > R - 1 ? R - 1 : x;
    const rect = boxes.map(bx => { const a0 = cl(Math.floor((bx.min[K[u]] - u0) / cu)), a1 = cl(Math.floor((bx.max[K[u]] - u0) / cu)), b0 = cl(Math.floor((bx.min[K[v]] - v0) / cv)), b1 = cl(Math.floor((bx.max[K[v]] - v0) / cv)); return { a0, a1, b0, b1, w: a1 - a0 + 1 }; });
    const grids = rect.map(r => new Float32Array(r.w * (r.b1 - r.b0 + 1)).fill(-Infinity));
    const t0 = performance.now(); let budget = 3e6;
    groups.forEach((ids, gi) => {
      const r = rect[gi], G = grids[gi];
      const put = (pu, pv, h) => { const i = cl(Math.floor((pu - u0) / cu)) - r.a0, j = cl(Math.floor((pv - v0) / cv)) - r.b0; if (i < 0 || j < 0 || i >= r.w || j > r.b1 - r.b0) return; const k = j * r.w + i; if (h > G[k]) G[k] = h; };
      for (const id of ids) {
        const g = S.parts[id].geom, a = g.getAttribute('position').array, ix = g.getIndex() ? g.getIndex().array : null;
        const fast = budget <= 0 || performance.now() - t0 > 600;      // Zeitgrenze: dann nur noch Eckpunkte
        if (fast) { for (let i = 0; i < a.length; i += 3) put(a[i + u], a[i + v], a[i + ax] * sg); continue; }
        const nt = ix ? ix.length / 3 : a.length / 9;
        for (let t = 0; t < nt; t++) {
          const i0 = (ix ? ix[t * 3] : t * 3) * 3, i1 = (ix ? ix[t * 3 + 1] : t * 3 + 1) * 3, i2 = (ix ? ix[t * 3 + 2] : t * 3 + 2) * 3;
          const au = a[i0 + u], av = a[i0 + v], ah = a[i0 + ax] * sg, bu = a[i1 + u] - au, bv = a[i1 + v] - av, bh = a[i1 + ax] * sg - ah, du = a[i2 + u] - au, dv = a[i2 + v] - av, dh = a[i2 + ax] * sg - ah;
          const m = Math.min(48, Math.max(1, Math.ceil(Math.max(Math.abs(bu) / cu, Math.abs(bv) / cv, Math.abs(du) / cu, Math.abs(dv) / cv, Math.abs(du - bu) / cu, Math.abs(dv - bv) / cv))));
          if (m === 1) { put(au, av, ah); put(au + bu, av + bv, ah + bh); put(au + du, av + dv, ah + dh); budget -= 3; continue; }
          for (let p = 0; p <= m; p++) for (let q = 0; q <= m - p; q++) { const f = p / m, e = q / m; put(au + bu * f + du * e, av + bv * f + dv * e, ah + bh * f + dh * e); }
          budget -= (m + 1) * (m + 2) / 2;
        }
      }
    });
    const over = groups.map(() => []);
    for (let x = 0; x < n; x++) for (let y = 0; y < n; y++) {
      if (x === y || hMax[x] <= hMin[y] + tol) continue;          // X reicht nirgends über Y hinaus
      const A = rect[x], B = rect[y], i0 = Math.max(A.a0, B.a0), i1 = Math.min(A.a1, B.a1), j0 = Math.max(A.b0, B.b0), j1 = Math.min(A.b1, B.b1);
      if (i0 > i1 || j0 > j1) continue;                             // liegen nebeneinander
      const GX = grids[x], GY = grids[y]; let hits = 0;
      for (let j = j0; j <= j1 && hits < 3; j++) for (let i = i0; i <= i1; i++) {
        const hx = GX[(j - A.b0) * A.w + i - A.a0], hy = GY[(j - B.b0) * B.w + i - B.a0];
        if (hx > hy + tol && hy > -Infinity) { if (++hits >= 3) break; }
      }
      if (hits >= 3) over[x].push(y);
    }
    // Ebene = 1 + höchste Ebene der Komponenten darunter (Zyklen werden abgefangen)
    const done = new Array(n).fill(false), busy = new Array(n).fill(false);
    const level = (x) => { if (done[x]) return lv[x]; if (busy[x]) return 0; busy[x] = true; let l = 0; for (const y of over[x]) if (!over[y].includes(x)) l = Math.max(l, level(y) + 1); busy[x] = false; done[x] = true; return (lv[x] = l); };
    for (let x = 0; x < n; x++) level(x);
  }
  if (fanCache.size > 200) fanCache.clear();
  fanCache.set(key, lv);
  return lv;
}
const dashMat = new THREE.LineDashedMaterial({ color: 0x5c6470, dashSize: 1, gapSize: 1, transparent: true, opacity: 0.8 });
function makeArrow(from, dir, len) {
  const diag = modelBox.getSize(new THREE.Vector3()).length();
  const r = Math.max(diag * 0.0035, Math.min(len * 0.035, diag * 0.006));
  const headL = Math.min(len * 0.32, r * 9), headR = r * 3;
  const g = new THREE.Group();
  const shaft = new THREE.Mesh(new THREE.CylinderGeometry(r, r, len - headL, 16), arrowMat); shaft.position.y = (len - headL) / 2;
  const head = new THREE.Mesh(new THREE.ConeGeometry(headR, headL, 24), arrowMat); head.position.y = len - headL / 2;
  g.add(shaft, head); g.position.copy(from);
  g.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir);
  return g;
}
// Eigene Farben für Teile im Schritt (Kontrast). Standard ist Orange; Blau bleibt dem Montagepfeil vorbehalten.
const CONTRAST = ['#e8590c', '#2b8a3e', '#7048e8', '#f2c200', '#0c8599', '#c2255c', '#8d5524', '#495057'];
const colMats = new Map();
function colMat(hex) {
  if (!hex) return null;
  if (!colMats.has(hex)) { const c = new THREE.Color(hex); colMats.set(hex, new THREE.MeshStandardMaterial({ color: c, metalness: 0.05, roughness: 0.5, emissive: c.clone().multiplyScalar(0.18) })); }
  return colMats.get(hex);
}
let offscreen = false;      // beim Erzeugen von Bildern keine Auswahl-Hervorhebung
function markPicked() { if (offscreen) return; picked.forEach(id => { const m = meshes[id]; if (m) { m.visible = true; m.material = mats.pick; } }); rowHover.forEach(id => { const m = meshes[id]; if (m) { m.visible = true; m.material = mats.hover; } }); }
// ---- Teil unter dem Mauszeiger: kurz hervorheben und Name / Art.-Nr. / Schritt anzeigen ----
let hoverMesh = null, hoverMat = null, hoverTimer = 0, hoverXY = null;
const rowHover = new Set();                   // Hervorhebung aus der Materialtabelle
function hoverOff() {
  clearTimeout(hoverTimer); hoverXY = null;
  if (hoverMesh) { hoverMesh.material = hoverMat; hoverMesh = null; needRender = true; }
  const t = ROOT && $('#cad-tip', ROOT); if (t) t.hidden = true;
}
function partInfo(id) {
  const p = S.parts[id], b = bomOf(p), si = S.steps.findIndex(st => st.parts.includes(id)), u = unitOf(id);
  return { name: labelOf(p), art: b ? b.art : '', pos: b ? b.pos : '', step: si, unit: u && u.ids.length > 1 ? (u.name || 'Baugruppe') : '', raw: p.clean !== labelOf(p) ? p.clean : '' };
}
function onHoverMove(e) {
  if (e.buttons || wireDrag || (pickMode && pickMode.mode === 'wire') || !S.analyzed) return hoverOff();
  hoverXY = [e.clientX, e.clientY];
  clearTimeout(hoverTimer);
  hoverTimer = setTimeout(hoverNow, 140);       // erst wenn die Maus kurz ruht – spart Rechenzeit bei großen Modellen
}
function hoverNow() {
  if (!hoverXY || !renderer) return;
  const r = renderer.domElement.getBoundingClientRect();
  const v = new THREE.Vector2(((hoverXY[0] - r.left) / r.width) * 2 - 1, -((hoverXY[1] - r.top) / r.height) * 2 + 1);
  const rc = new THREE.Raycaster(); rc.setFromCamera(v, camera);
  const hits = rc.intersectObjects(meshes.filter(m => m.visible && m.material !== mats.faint && m.material !== mats.hover || m === hoverMesh), false);
  const hit = hits.find(h => h.object.material !== mats.ghost && h.object !== hoverMesh || (h.object === hoverMesh && hoverMat !== mats.ghost)) || null;
  const m = hit ? hit.object : null;
  if (m !== hoverMesh) {
    if (hoverMesh) hoverMesh.material = hoverMat;
    hoverMesh = m; hoverMat = m ? m.material : null;
    if (m && m.material !== mats.pick) m.material = mats.hover;
    needRender = true;
  }
  const t = ROOT && $('#cad-tip', ROOT); if (!t) return;
  if (!m) { t.hidden = true; return; }
  const I = partInfo(m.userData.id);
  t.innerHTML = `<b>${esc(I.name)}</b>${I.art ? `<span>Art.-Nr. ${esc(I.art)}${I.pos ? ' · Pos. ' + esc(I.pos) : ''}</span>` : '<span class="muted">ohne Art.-Nr.</span>'}${I.raw ? `<span class="muted">CAD: ${esc(I.raw)}</span>` : ''}<span>${I.step >= 0 ? 'Schritt ' + (I.step + 1) : 'nicht in der Anleitung'}${I.unit ? ' · in 📦 ' + esc(I.unit) : ''}</span>${(() => { const bs = bmksOfPart(m.userData.id); return bs.length ? `<span style="color:#ffd43b">⚡ ${bs.map(b => esc(shortBmk(b)) + (descOf(b) ? ' ' + esc(descOf(b)) : '')).join(', ')}</span>` : ''; })()}`;
  const vr = t.parentElement.getBoundingClientRect();
  t.hidden = false;
  let x = hoverXY[0] - vr.left + 14, y = hoverXY[1] - vr.top + 16;
  if (x + t.offsetWidth > vr.width - 6) x = hoverXY[0] - vr.left - t.offsetWidth - 10;
  if (y + t.offsetHeight > vr.height - 6) y = hoverXY[1] - vr.top - t.offsetHeight - 10;
  t.style.left = Math.max(4, x) + 'px'; t.style.top = Math.max(4, y) + 'px';
}
// Nur für die Ansicht beim Bearbeiten (nicht im Folienbild): einzeln ausgeblendete Teile
const hiddenParts = new Set();
const PV_LABEL = { show: 'Verbaute: sichtbar', faint: 'Verbaute: durchsichtig', hide: 'Verbaute: aus' };
function clearArrows() { arrowGroup.traverse(o => { if (o !== arrowGroup) o.geometry?.dispose(); }); arrowGroup.clear(); }
function applyStep(si) {
  const st = S.steps[si]; if (!st) return;
  hoverMesh = null;
  clearWires();
  if (st.kind === 'wire') { clearArrows(); st._box = applyWireStep(st); markPicked(); needRender = true; return; }
  const placed = placedBefore(si); const now = new Set(st.parts);
  const po = partOffsets(si), off = po && po.main;
  const baseIds = new Set(S.steps[0]?.parts || []);
  const stepHide = new Set(st.hide || []);      // nur in diesem Schritt ausgeblendet (auch im Folienbild)
  meshes.forEach((m, id) => {
    m.position.set(0, 0, 0); ghostMeshes[id].visible = false;
    if (now.has(id)) { m.visible = true; m.material = colMat(st.colors?.[id]) || mats.newp; const o = po && po.offs.get(id); if (o) { m.position.copy(o); ghostMeshes[id].visible = true; } }
    else if (placed.has(id)) {
      const pv = offscreen ? 'show' : (S.meta.placedView || 'show');
      m.visible = pv !== 'hide'; m.material = pv === 'faint' ? mats.faint : baseIds.has(id) ? mats.base : mats.placed;
    }
    else { m.visible = S.meta.ghost; m.material = mats.ghost; }
    if ((!offscreen && hiddenParts.has(id)) || stepHide.has(id)) { m.visible = false; ghostMeshes[id].visible = false; }
  });
  clearArrows();
  if (off && !po.lines) {
    const c = partsBox(st.parts).getCenter(new THREE.Vector3());
    const len = off.length();
    arrowGroup.add(makeArrow(c.clone().add(off.clone().multiplyScalar(0.92)), off.clone().normalize().negate(), len * 0.8));
  }
  if (po && po.lines) {                         // Explosionszeichnung: gestrichelte Montagelinien je Komponente
    const diag = modelBox.getSize(new THREE.Vector3()).length();
    dashMat.dashSize = diag * 0.008; dashMat.gapSize = diag * 0.006;
    for (const ids of fanGroups(st)) {
      const o = po.offs.get(ids[0]); if (!o || o.lengthSq() < 1e-9) continue;
      const c = partsBox(ids).getCenter(new THREE.Vector3());
      const ln = new THREE.Line(new THREE.BufferGeometry().setFromPoints([c, c.clone().add(o)]), dashMat); ln.computeLineDistances(); arrowGroup.add(ln);
    }
    if (off) { const top = partsBox(st.parts).getCenter(new THREE.Vector3()).add(off).add(off.clone().normalize().multiplyScalar(diag * 0.04));
      arrowGroup.add(makeArrow(top, off.clone().normalize().negate(), Math.min(off.length() * 0.35, diag * 0.08))); }
  }
  needRender = true;
  markPicked();
}
function autoCam(si, cam, aspect) {
  const st = S.steps[si];
  if (st.kind === 'wire') {
    const bx = (st._box && !st._box.isEmpty()) ? st._box.clone() : modelBox.clone();
    const sph = bx.getBoundingSphere(new THREE.Sphere()); const r = Math.max(sph.radius * 1.15, modelBox.getSize(new THREE.Vector3()).length() * 0.22);
    const fov = cam.fov * Math.PI / 180; const fit = Math.min(fov, 2 * Math.atan(Math.tan(fov / 2) * aspect)); const dist = r / Math.sin(fit / 2) * 1.05;
    return { p: sph.center.clone().add(isoDir().multiplyScalar(dist)).toArray(), t: sph.center.toArray(), near: dist / 100, far: dist * 20 };
  }
  const b = st.kind === 'base' ? modelBox.clone() : partsBox(st.parts);
  const po = partOffsets(si); if (po) for (const ids of fanGroups(st)) { const o = po.offs.get(ids[0]); if (o) { const nb = partsBox(ids); nb.translate(o); b.union(nb); } }
  const minR = modelBox.getSize(new THREE.Vector3()).length() * 0.09;
  const sphere = b.getBoundingSphere(new THREE.Sphere());
  const r = Math.max(sphere.radius * (st.kind === 'base' ? 0.92 : 1.15), minR);
  let dir = isoDir();
  if (st.dir >= 0 && st.kind !== 'base') dir = dir.clone().add(DIRV[st.dir].clone().multiplyScalar(0.9)).normalize();
  const fov = cam.fov * Math.PI / 180; const fit = Math.min(fov, 2 * Math.atan(Math.tan(fov / 2) * aspect));
  const dist = r / Math.sin(fit / 2) * 1.05;
  return { p: sphere.center.clone().add(dir.multiplyScalar(dist)).toArray(), t: sphere.center.toArray(), near: dist / 100, far: dist * 20 };
}
function setCam(cam, v, ctrl) {
  const okArr = (a) => Array.isArray(a) && a.length === 3 && a.every(Number.isFinite);
  if (!v || !okArr(v.p) || !okArr(v.t)) return;          // ungültige gespeicherte Ansicht nicht übernehmen
  cam.position.fromArray(v.p); cam.near = v.near || 1; cam.far = v.far || 1e5; cam.updateProjectionMatrix();
  if (ctrl) { ctrl.target.fromArray(v.t); ctrl.update(); } else cam.lookAt(new THREE.Vector3().fromArray(v.t));
}
const SLIDE_W = 1600, SLIDE_H = 1500, SLIDE_ASPECT = SLIDE_W / SLIDE_H;   // Bildgröße auf der Folie
const camOk = (v) => v && [v.p, v.t].every(a => Array.isArray(a) && a.length === 3 && a.every(Number.isFinite));
const camFor = (si, cam, aspect) => camOk(S.steps[si].cam) ? S.steps[si].cam : autoCam(si, cam, aspect);
// 3D-Ansicht: automatisch so einpassen, dass alles im Folienausschnitt liegt (nicht nur in der breiteren Ansicht)
const viewAspect = () => Math.min(camera.aspect, SLIDE_ASPECT);
// Rahmen in der 3D-Ansicht = genau der Bereich, der aufs Folienbild kommt (gleiche Kamera, gleicher Öffnungswinkel)
function placeFrame() {
  const v = ROOT && $('#cad-viewer', ROOT), f = v && $('#cad-frame', v); if (!f) return;
  const W = v.clientWidth, H = v.clientHeight;
  const show = S.meta.frame !== false && W && H && S.steps[S.sel] && W / H > SLIDE_ASPECT * 1.01;
  f.hidden = !show; if (!show) return;
  const w = H * SLIDE_ASPECT; f.style.left = ((W - w) / 2) + 'px'; f.style.width = w + 'px'; f.style.top = '0'; f.style.height = H + 'px';
}
function showStep(si) { applyStep(si); setCam(camera, camFor(si, camera, viewAspect()), controls); placeFrame(); }
/* Bild eines Schritts – mit derselben Zeichenfläche wie die 3D-Ansicht, damit das Modell
   nur einmal im Grafikspeicher liegt (vorher: zweite Zeichenfläche → bei großen Modellen leere Bilder). */
function renderTo(si, w, h, bg) {
  initThree();
  const out = document.createElement('canvas'); out.width = w; out.height = h;
  const ctx = out.getContext('2d');
  if (gpuLost) { ctx.fillStyle = bg || VIEWER_BG; ctx.fillRect(0, 0, w, h); return out; }
  const prevPR = renderer.getPixelRatio(), prev = renderer.getSize(new THREE.Vector2());
  renderer.setPixelRatio(1); renderer.setSize(w, h, false);
  renderer.setClearColor(new THREE.Color(bg || VIEWER_BG));
  offCamera.aspect = w / h; offCamera.updateProjectionMatrix();
  offscreen = true; try { applyStep(si); } finally { offscreen = false; }
  setCam(offCamera, camFor(si, offCamera, w / h));
  if (S.steps[si]?.kind === 'wire') { if (hoverDot) hoverDot.visible = false; layoutWireLabels(offCamera); }
  renderer.render(scene, offCamera);
  ctx.drawImage(renderer.domElement, 0, 0, w, h);          // sofort abgreifen, solange der Puffer gefüllt ist
  try { drawLoupes(ctx, w, h, S.steps[si], offCamera, bg || VIEWER_BG); } catch (e) { console.warn('Lupen', e); }
  renderer.setPixelRatio(prevPR); renderer.setSize(Math.max(1, prev.x), Math.max(1, prev.y), false);
  renderer.setClearColor(new THREE.Color(VIEWER_BG)); needRender = true;
  return out;
}
function resetThree() {
  try { disposeScene(); renderer?.dispose(); controls?.dispose(); } catch (e) {}
  renderer?.domElement.remove(); renderer = null; scene = null; gpuLost = false; thumbs.clear();
}
function showGpuHint() {
  const box = ROOT && $('#cad-gpu', ROOT); if (box) { box.hidden = false; return; }
  API?.toast?.('Der Grafikspeicher reicht für dieses Modell nicht. Bitte mit Detailgrad „Grob“ neu laden.');
}
function onPick(e) {
  if (suppressPick) { suppressPick = false; return; }
  if (!downAt || Math.hypot(e.clientX - downAt[0], e.clientY - downAt[1]) > 4) return;
  const r = renderer.domElement.getBoundingClientRect();
  const v = new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
  const rc = new THREE.Raycaster(); rc.setFromCamera(v, camera);
  const hits = rc.intersectObjects(pickMode && pickMode.mode === 'wire' ? endTargets(pickMode.conn, pickMode.side) : meshes.filter(m => m.visible && m.material !== mats.faint && (!pickMode || m.material !== mats.ghost)), false);
  const hit = hits.find(h => h.object.material !== mats.ghost) || hits[0];   // durchsichtige Folgeteile nur, wenn nichts davor liegt
  if (pickMode) {
    if (!hit) return;
    if (pickMode.mode === 'wire') {             // Aderende genau setzen: Punkt + Flächenrichtung
      const c = elecInit().conns.find(x => x.id === pickMode.conn); const side = pickMode.side;
      const nrm = hit.face ? hit.face.normal.clone().transformDirection(hit.object.matrixWorld) : null;
      if (nrm && nrm.dot(rc.ray.direction) > 0) nrm.negate();       // zur Kamera hin zeigen
      if (c) { c.pos = c.pos || {}; c.pos[side] = { p: hit.point.toArray(), n: nrm ? nrm.toArray() : null }; }
      const next = c && side === 'a' && c.b.kind !== 'ext' && !(c.pos && c.pos.b) && pickMode.chain ? { mode: 'wire', conn: c.id, side: 'b' } : null;
      toast(c ? `${short(c[side])}: Anschluss gesetzt` + (next ? ` – jetzt ${short(c.b)} antippen` : '') : 'Gesetzt');
      pickMode = next; thumbs.delete(S.steps[S.sel]?.uid); renderIns(); showStep(S.sel); scheduleThumbs(); return;
    }
    const E = elecInit(); const b = pickMode.bmk;
    if (pickMode.mode === 'partadd') {
      const id = hit.object.userData.id; const m = E.map[b] && E.map[b].type === 'part' ? E.map[b] : (E.map[b] = { type: 'part', ids: [] });
      if (m.ids.includes(id)) m.ids = m.ids.filter(x => x !== id); else m.ids.push(id);
      if (!m.ids.length) delete E.map[b];
      toast(`${shortBmk(b)}: ${m.ids.length} Teil${m.ids.length === 1 ? '' : 'e'}`);
      updateUse(); regenTexts(); renderIns(); previewBmk(b); thumbs.clear(); scheduleThumbs(); return;
    }
    if (pickMode.mode === 'marker') E.map[b] = { type: 'marker', p: hit.point.toArray() };
    else E.map[b] = { type: 'part', ids: [hit.object.userData.id] };
    toast(shortBmk(b) + (pickMode.mode === 'marker' ? ': Position gesetzt' : ' → ' + labelOf(S.parts[hit.object.userData.id])));
    pickMode = null; updateUse(); regenTexts(); renderIns(); showStep(S.sel); thumbs.clear(); scheduleThumbs(); return;
  }
  // Teile im 3D anwählen: Klick = auswählen, Strg/Umschalt + Klick = zur Auswahl hinzufügen/entfernen
  if (!hit) { if (picked.size) { picked.clear(); applyStep(S.sel); } return renderPickBox(); }
  const id = hit.object.userData.id;
  const u = !e.altKey && unitOf(id); const grp = u ? u.ids : [id];     // Einheit gemeinsam wählen (Alt + Klick: nur das Einzelteil)
  if (e.ctrlKey || e.metaKey || e.shiftKey) { if (picked.has(id)) grp.forEach(x => picked.delete(x)); else grp.forEach(x => picked.add(x)); }
  else if (picked.size === grp.length && grp.every(x => picked.has(x))) {
    if (grp.length > 1) { picked.clear(); picked.add(id); toast('Einzelteil: ' + labelOf(S.parts[id])); }   // erneut klicken = in die Baugruppe hinein
    else picked.clear();
  }
  else if (picked.size === 1 && picked.has(id)) picked.clear();
  else { picked.clear(); grp.forEach(x => picked.add(x)); }
  applyStep(S.sel); renderPickBox();
}
const picked = new Set();
function updateUnhide() {
  const b = ROOT && $('#cad-unhide', ROOT); if (b) { b.hidden = !hiddenParts.size; b.textContent = `👁 ${hiddenParts.size} einblenden`; }
  const c = ROOT && $('#cad-unhide-st', ROOT), n = (S.steps[S.sel]?.hide || []).length; if (c) { c.hidden = !n; c.textContent = `👁 Schritt: ${n} einblenden`; }
}
// Ausblenden: nur im angezeigten Schritt (gespeichert, gilt auch fürs Folienbild) oder in allen Schritten (nur Ansicht)
function hidePicked(where) {
  if (!picked.size) return;
  if (where === 'step') {
    const st = S.steps[S.sel]; if (!st) return;
    st.hide = [...new Set([...(st.hide || []), ...picked])];
    thumbs.delete(st.uid); scheduleThumbs(); scheduleSave();
    toast(`${picked.size} Teil${picked.size === 1 ? '' : 'e'} in Schritt ${S.sel + 1} ausgeblendet`, 'Rückgängig', () => undo());
  } else { picked.forEach(id => hiddenParts.add(id)); toast(`${picked.size} Teil${picked.size === 1 ? '' : 'e'} in allen Schritten ausgeblendet (nur Ansicht)`); }
  picked.clear(); if (where === 'step') renderWork(); else { renderPickBox(); updateUnhide(); applyStep(S.sel); }
}
function renderPickBox() {
  const box = ROOT && $('#cad-pick', ROOT); if (!box) return;
  [...picked].forEach(id => { if (!S.parts[id]) picked.delete(id); });
  if (!picked.size) { box.hidden = true; box.innerHTML = ''; return; }
  const ids = [...picked], cur = S.steps[S.sel];
  const where = (id) => { const i = S.steps.findIndex(s => s.parts.includes(id)); return i >= 0 ? 'Schritt ' + (i + 1) : 'nicht verbaut'; };
  const head = ids.length === 1
    ? (() => { const I = partInfo(ids[0]), u = unitOf(ids[0]); return `<b>${esc(I.name)}</b><span class="tiny">${I.art ? 'Pos. ' + esc(I.pos) + ' · ' + esc(I.art) : 'nicht in der Stückliste zugeordnet'} · ${where(ids[0])}</span>${I.raw ? `<span class="tiny muted">CAD-Name: ${esc(I.raw)}</span>` : ''}${I.unit ? `<span class="tiny">Teil von 📦 ${esc(I.unit)} <button class="btn sm ghost" data-cad="pickunitall" data-id="${ids[0]}" style="min-height:26px;padding:2px 8px">ganze Baugruppe wählen</button></span>` : ''}`; })()
    : (() => {
      const u = unitOf(ids[0]), isUnit = u && u.ids.length === ids.length && ids.every(id => u.ids.includes(id));
      const m = new Map(); ids.forEach(id => { const I = partInfo(id), k = I.name + '|' + I.art; if (!m.has(k)) m.set(k, Object.assign(I, { ids: [] })); m.get(k).ids.push(id); });
      const rows = [...m.values()].sort((a, b) => a.name.localeCompare(b.name, 'de'));
      return `<b>${isUnit ? '📦 ' + esc(u.name || 'Baugruppe') : ids.length + ' Teile ausgewählt'}</b><span class="tiny">${isUnit ? (u.art ? 'Art.-Nr. ' + esc(u.art) + ' · ' : '') : ''}${ids.length} Teile · Komponente antippen zum Anzeigen</span>
        <div class="cmps">${rows.map(r => `<button class="cmp" data-cad="picksub" data-hl="${r.ids.join(',')}" data-ids="${r.ids.join(',')}" title="${esc(r.name)} – im 3D zeigen"><span class="n">${r.ids.length}×</span><span>${esc(r.name)}</span><span class="a">${esc(r.art || '–')}</span></button>`).join('')}</div>`;
    })();
  const cut = (t) => t.length > 28 ? t.slice(0, 27) + '…' : t;
  const curOk = cur && cur.kind !== 'wire' && !ids.every(id => cur.parts.includes(id));   // schon hier? dann „neuer Schritt“ vorschlagen
  // Zu dem Arbeitsschritt springen, in dem das Teil montiert wird
  const stepsOf = [...new Set(ids.map(id => S.steps.findIndex(st => st.parts.includes(id))))].sort((a, b) => a - b);
  const jump = stepsOf.length === 1 && stepsOf[0] === S.sel ? `<div class="tiny" style="margin-top:4px;color:var(--ok)">✓ wird in diesem Schritt montiert</div>`
    : `<div class="row" style="gap:6px;margin-top:6px;flex-wrap:wrap">${stepsOf.slice(0, 5).map(i => i < 0 ? '<span class="tiny muted">nicht in der Anleitung</span>'
        : `<button class="btn sm primary" data-cad="pickgo" data-i="${i}" title="${esc(S.steps[i].title || '')}">↪ Zu Schritt ${i + 1}</button>`).join('')}${stepsOf.length > 5 ? ' …' : ''}</div>`;
  const elFirst = insTab === 'elec';
  box.innerHTML = `${head}${elFirst ? elecPickSection(ids, true) : ''}${jump}
    <label class="tiny" for="cad-pick-to" style="margin-top:6px">Verschieben nach</label>
    <select id="cad-pick-to">
      ${curOk ? `<option value="${S.sel}">Schritt ${S.sel + 1} (aktuell angezeigt)</option>` : ''}
      <optgroup label="Als neuen Schritt"><option value="new:after">→ neuer Schritt nach ${S.sel + 1}</option><option value="new:before">→ neuer Schritt vor ${S.sel + 1}</option><option value="new:end">→ neuer Schritt ganz am Ende</option></optgroup>
      <optgroup label="Zu Schritt hinzufügen">${S.steps.map((st, i) => st.kind === 'wire' || i === S.sel ? '' : `<option value="${i}">Schritt ${i + 1} – ${esc(cut(st.title || ''))}</option>`).join('')}</optgroup>
    </select>
    <div class="row" style="margin-top:6px;gap:6px"><button class="btn sm primary" data-cad="pickmove">Verschieben</button><button class="btn sm ghost" data-cad="pickclose">Auswahl aufheben</button><button class="btn sm ghost" data-cad="pickhide" data-where="step" title="Nur in diesem Schritt ausblenden – wird gespeichert und gilt auch fürs Folienbild (Taste H)">🙈 Nur in diesem Schritt</button><button class="btn sm ghost" data-cad="pickhide" data-where="all" title="In allen Schritten ausblenden – nur in der Ansicht, nicht im Folienbild (Umschalt + H)">🙈 In allen Schritten</button>${unitsTouching([...picked]).length ? '<button class="btn sm ghost" data-cad="pickdetach" title="Gewählte Teile aus ihrer Baugruppe lösen (Alt + Klick wählt ein Einzelteil)">⤴ Aus Baugruppe lösen</button>' : ''}${picked.size > 1 || unitList().length ? `<button class="btn sm" data-cad="pickunit" title="Neue Baugruppe bilden oder zu einer bestehenden hinzufügen">📦 ${unitList().length ? 'Baugruppe …' : 'Baugruppe bilden'}</button>` : ''}</div>
    ${elFirst ? '' : elecPickSection(ids)}
    <span class="tiny muted">Baugruppe nochmal anklicken: Einzelteil · Strg + Klick: weitere Teile dazu · Doppelklick: direkt zum Schritt · H: nur hier ausblenden · Umschalt+H: überall</span>`;
  box.hidden = false;
  const inp = $('#cad-pick-bmk', box); if (inp) inp.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); assignPickedBmk('set'); } });
  const det = $('details.el-pick', box); if (det) det.addEventListener('toggle', () => { elPickOpen = det.open; });
}
// ---- Elektro: gewählte 3D-Teile direkt einem Betriebsmittelkennzeichen (BMK) zuordnen ----
function bmksOfPart(id) { const E = elecInit(); return Object.keys(E.map).filter(b => E.map[b].type === 'part' && E.map[b].ids.includes(id)); }
function allBmks() {
  const E = elecInit();
  return [...E.devices.map(d => ({ b: d.bmk, t: (d.desc || 'Gerät') + (d.group ? ' · ' + d.group : '') })), ...E.terminals.map(t => ({ b: t, t: 'Klemmleiste' }))]
    .filter((x, i, a) => a.findIndex(y => y.b === x.b) === i).sort((x, y) => natCmp(shortBmk(x.b), shortBmk(y.b)));
}
function elecPickSection(ids, first) {
  const E = elecInit(), list = allBmks();
  const has = [...new Set(ids.flatMap(bmksOfPart))].sort((x, y) => natCmp(shortBmk(x), shortBmk(y)));
  const opts = list.map(x => { const m = E.map[x.b]; return `<option value="${esc(x.b)}">${esc(shortBmk(x.b) + ' – ' + x.t + (m ? (m.type === 'part' ? ` (✓ ${m.ids.length} Teil${m.ids.length === 1 ? '' : 'e'})` : ' (📍)') : ''))}</option>`; }).join('');
  return `<details class="el-pick" ${first || elPickOpen || has.length ? 'open' : ''}><summary class="small" style="cursor:pointer;margin-top:6px"><b>⚡ Elektro-Kennzeichen</b>${has.length ? ` · ${has.map(b => esc(shortBmk(b))).join(', ')}` : ''}</summary>
    ${has.length ? `<div class="row" style="gap:4px;flex-wrap:wrap;margin:4px 0">${has.map(b => `<span class="chip" title="${esc(b + ' ' + descOf(b))}">⚡ ${esc(shortBmk(b))}${descOf(b) ? ' · ' + esc(cutTxt(descOf(b), 18)) : ''}<button data-cad="pickel-rm" data-bmk="${esc(b)}" aria-label="Zuordnung lösen">×</button></span>`).join('')}</div>` : ''}
    <div class="row" style="gap:6px;margin-top:4px;align-items:stretch">
      <input id="cad-pick-bmk" list="cad-bmk-l" placeholder="${list.length ? 'Kennzeichen wählen, z. B. M1 oder X8' : 'Kennzeichen eingeben, z. B. M1 oder X8'}" autocomplete="off" style="flex:1;min-width:0">
      <datalist id="cad-bmk-l">${opts}</datalist>
    </div>
    <div class="row" style="gap:6px;margin-top:6px;flex-wrap:wrap"><button class="btn sm primary" data-cad="pickel" data-how="set" title="Kennzeichen bekommt genau die gewählten Teile">Zuordnen</button><button class="btn sm" data-cad="pickel" data-how="add" title="Gewählte Teile zu den bereits zugeordneten Teilen dazunehmen (Block)">＋ dazu nehmen</button></div>
    ${E.res ? '' : '<span class="tiny muted">Ohne Schaltplan-PDF: neue Kennzeichen werden angelegt (X… = Klemmleiste, sonst Gerät). Verbindungen dann im Reiter ⚡ Elektro.</span>'}
  </details>`;
}
let elPickOpen = false;
const cutTxt = (t, n) => t.length > n ? t.slice(0, n - 1) + '…' : t;
function resolveBmk(txt) {
  const E = elecInit(); txt = String(txt || '').trim(); if (!txt) return null;
  const list = allBmks().map(x => x.b);
  const hit = list.find(b => b === txt) || list.find(b => b.toLowerCase() === txt.toLowerCase());
  if (hit) return hit;
  const sh = list.filter(b => shortBmk(b).toLowerCase() === shortBmk(txt).toLowerCase());
  if (sh.length === 1) return sh[0];
  if (sh.length > 1) { toast(`„${txt}“ gibt es mehrfach – bitte aus der Liste wählen`); return null; }
  // neu anlegen
  if (!E.res) E.res = { pages: 0, textPages: 0 };
  if (/^X\d/i.test(shortBmk(txt))) E.terminals = [...new Set([...E.terminals, txt])];
  else E.devices = [...E.devices, { bmk: txt, desc: '' }];
  toast(`Neues Kennzeichen ${shortBmk(txt)} angelegt`);
  return txt;
}
function assignPickedBmk(how) {
  const inp = ROOT && $('#cad-pick-bmk', ROOT); const ids = [...picked]; if (!ids.length) return;
  const b = resolveBmk(inp?.value); if (!b) { if (!inp?.value.trim()) toast('Bitte ein Kennzeichen wählen oder eingeben'); inp?.focus(); return; }
  histTrack();
  const E = elecInit(), old = E.map[b];
  const keep = how === 'add' && old && old.type === 'part' ? old.ids : [];
  E.map[b] = { type: 'part', ids: [...new Set([...keep, ...ids])] };
  elPickOpen = true;
  updateUse(); regenTexts(); thumbs.clear(); scheduleThumbs(); renderIns(); renderPickBox(); applyStep(S.sel);
  toast(`⚡ ${shortBmk(b)} → ${E.map[b].ids.length === 1 ? labelOf(S.parts[E.map[b].ids[0]]) : E.map[b].ids.length + ' Teile'}`);
}
// Mehrere Teile auf einmal verschieben; der angezeigte Schritt bleibt gewählt
function movePartsTo(ids, to) {
  const ctx = posCtx();
  const cur = S.steps[S.sel];
  const fromOf = (id) => S.steps.find(st => st.parts.includes(id));
  let target;
  if (typeof to === 'string') {
    const first = fromOf(ids[0]) || cur;
    const at = to === 'new:end' ? S.steps.length : S.sel + (to === 'new:before' ? 0 : 1);
    target = { uid: rid(), parts: [], dir: first?.kind === 'wire' ? -1 : (first?.dir ?? -1), kind: ids.every(id => RX_FAST.test(labelOf(S.parts[id]))) ? 'fast' : 'part', title: '', text: '', note: '', tools: '', auto: true, cam: null };
    S.steps.splice(at, 0, target);
  } else { target = S.steps[to]; if (!target || target.kind === 'wire') return; }
  for (const id of ids) { const f = fromOf(id); if (f === target) continue; if (f) f.parts = f.parts.filter(x => x !== id); target.parts.push(id); }
  // Teile, die den Schritt ihrer Baugruppe verlassen, gehören nicht mehr dazu
  const leaving = ids.filter(id => unitsTouching([id]).some(g => g.ids.includes(id) && S.steps.find(st => st.parts.includes(g.main)) !== target));
  if (leaving.length) detachFromUnits(leaving, false);
  afterChange();
  stayNear(ctx); refreshSel();
  const n = S.steps.indexOf(target) + 1;
  toast(`${ids.length === 1 ? '„' + labelOf(S.parts[ids[0]]) + '“' : ids.length + ' Teile'} → Schritt ${n}`, 'Anzeigen', () => select(n - 1));
}

// ======================= Oberfläche =======================
const STYLE = `
.cad-drops{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:12px}
.cad-drop{position:relative;display:block;background:#fff;border:2px dashed #d6c0cb;border-radius:var(--r);padding:16px;cursor:pointer;min-height:150px}
.cad-drop:hover,.cad-drop.over{border-color:var(--brand);background:var(--brand-soft)}
.cad-drop.filled{border-style:solid;border-color:var(--ok);background:#fff}
.cad-drop input{position:absolute;inset:0;opacity:0;cursor:pointer;min-height:0}
.cad-drop .ic{font-size:26px}
.cad-drop b{display:block;font-size:17px;margin:4px 0 2px}
.cad-drop .file{display:block;margin-top:8px;font-weight:600;color:var(--ok);word-break:break-all;font-size:14px}
.cad-prog-row{display:grid;grid-template-columns:22px 1fr auto;gap:10px;align-items:center;font-size:14px;color:var(--ink3);padding:3px 0}
.cad-prog-row .d{width:14px;height:14px;border-radius:50%;border:2px solid #d3d3d8}
.cad-prog-row.active{color:var(--ink);font-weight:600}.cad-prog-row.active .d{border-color:var(--brand);border-top-color:transparent;animation:rot .8s linear infinite}
.cad-prog-row.done{color:var(--ink2)}.cad-prog-row.done .d{border-color:var(--ok);background:var(--ok)}
.cad-diag{margin-top:14px;font-size:13px}.cad-diag summary{cursor:pointer;color:var(--ink2);padding:8px 0;min-height:44px}.cad-diag pre{white-space:pre-wrap;word-break:break-word;background:#fff;border:1px solid var(--line);border-radius:8px;padding:10px;font-size:12px;max-height:260px;overflow:auto;margin:6px 0 8px}
.cad-bar{height:5px;border-radius:3px;background:#ececf0;overflow:hidden;margin-top:8px}.cad-bar i{display:block;height:100%;width:0;background:var(--brand);transition:width .2s}
.cad-how{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:14px}
.cad-how b{display:block;color:var(--brand)}
.cad-work{display:grid;grid-template-columns:290px minmax(0,1fr) 360px;gap:14px;align-items:start}
.cad-list{display:flex;flex-direction:column;gap:6px;max-height:var(--cad-h, calc(100vh - 210px));overflow:auto;padding:2px}
.cad-step{display:grid;grid-template-columns:24px 64px minmax(0,1fr) auto;gap:8px;align-items:center;background:#fff;border-radius:var(--r-s);box-shadow:var(--shadow);padding:6px;cursor:pointer;border:2px solid transparent;position:relative}
.cad-step.sel{border-color:var(--brand)}
.cad-multibar{position:sticky;top:0;z-index:3;background:#fff;border:2px solid var(--brand);border-radius:var(--r-s);padding:8px 10px;display:grid;gap:5px;margin-bottom:6px;box-shadow:var(--shadow)}
.cad-multibar select{min-height:36px;font-size:13px;padding:0 6px}.cad-multibar .btn{min-height:34px}
.cad-step.multi{background:var(--brand-soft);box-shadow:inset 4px 0 0 var(--brand),var(--shadow)}
.cad-ptab tr.mat-off td{opacity:.45}.cad-ptab tr.mat-off td:first-child{opacity:1}.mat-vis{width:18px;height:18px;min-height:0;accent-color:var(--brand)}
.el-block{display:flex;flex-wrap:wrap;gap:4px;align-items:center;margin-top:6px}.el-block .chip button{border:0;background:none;cursor:pointer;margin-left:2px;padding:0 2px;font-size:14px;color:var(--ink3)}
.cad-frame{position:absolute;pointer-events:none;z-index:1;border:1px dashed rgba(60,66,76,.35);box-shadow:0 0 0 9999px rgba(30,34,40,.07)}
.cad-viewer{overflow:hidden}
.cad-frame span{position:absolute;right:6px;bottom:6px;font:500 10px/1 system-ui,sans-serif;color:rgba(60,66,76,.6);letter-spacing:.02em}
.cad-modal{position:fixed;inset:0;z-index:200;background:rgba(20,22,28,.45);display:grid;place-items:center;padding:16px}
.cad-modal-box{background:#fff;border-radius:14px;padding:18px;width:min(460px,100%);box-shadow:0 20px 50px rgba(0,0,0,.25)}
.cad-unitlist{display:grid;gap:2px}.cad-unit{display:flex;gap:8px;align-items:center;justify-content:space-between;padding:8px 0;border-bottom:1px solid var(--line)}.cad-unit:last-child{border-bottom:0}
.cad-sublist{display:grid;gap:4px;max-height:220px;overflow:auto;padding-left:26px}
.cad-toolbar{position:sticky;top:0;z-index:2;background:var(--bg);padding:2px 2px 8px;display:grid;gap:2px}
.cad-toolbar select{min-height:38px;font-size:14px}
.cad-list.tool-on .cad-step:not(.tool-hl){opacity:.38}
.cad-step.tool-hl{background:#fff9db;box-shadow:inset 4px 0 0 #f2c200,var(--shadow)}
.cad-step .num .tool-chk{display:block;margin:0 auto 2px;width:18px;height:18px;min-height:0;accent-color:var(--brand)}
.cad-step.drag-over::before{content:"";position:absolute;left:6px;right:6px;top:-5px;height:3px;border-radius:2px;background:var(--brand)}
.cad-step .num{font-weight:800;color:var(--brand);text-align:center}
.cad-step img{width:64px;height:60px;border-radius:8px;object-fit:cover;background:#eceef1;display:block}
.cad-step .t{font-weight:600;font-size:14px;line-height:1.25;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
.cad-step .mv{display:flex;flex-direction:column}
.cad-step .mv button{width:32px;height:28px;border:0;background:transparent;color:var(--ink2);border-radius:6px}
.cad-step .mv button:disabled{opacity:.25}
@media(pointer:coarse){.cad-step{grid-template-columns:24px 64px minmax(0,1fr) auto}.cad-step .mv button{width:44px;height:40px}}
.cad-viewer{position:relative;height:var(--cad-h, calc(100vh - 210px));min-height:380px;border-radius:var(--r);overflow:hidden;background:${VIEWER_BG};box-shadow:var(--shadow)}
.cad-viewer canvas{display:block;width:100%;height:100%;touch-action:none}
.cad-vtop{position:absolute;left:10px;right:10px;top:10px;display:flex;gap:8px;flex-wrap:wrap;align-items:flex-start;pointer-events:none}
.cad-vtop>*{pointer-events:auto}
.cad-vtitle{background:rgba(255,255,255,.94);border-radius:10px;padding:8px 12px;box-shadow:var(--shadow);margin-right:auto;max-width:100%}
.cad-vtitle .k{font-size:12px;font-weight:700;color:var(--brand);text-transform:uppercase;letter-spacing:.04em}
.cad-vtitle .h{font-weight:700}
.cad-tools{display:flex;gap:4px;background:rgba(255,255,255,.94);border-radius:10px;padding:4px;box-shadow:var(--shadow);flex-wrap:wrap}
.cad-tg:disabled{opacity:.35;cursor:default}
.cad-tg{border:0;background:transparent;border-radius:7px;padding:6px 10px;font-size:13px;font-weight:600;color:var(--ink2);min-height:34px}
.cad-tg[aria-pressed="true"]{background:var(--brand-soft);color:var(--brand)}
.cad-nav{position:absolute;left:50%;bottom:12px;transform:translateX(-50%);display:flex;gap:6px;align-items:center;background:rgba(255,255,255,.95);border-radius:999px;padding:4px;box-shadow:var(--shadow)}
.cad-nav button{width:38px;height:38px;border-radius:50%;border:1.5px solid var(--line);background:#fff;font-size:18px}
.cad-nav span{min-width:64px;text-align:center;font-weight:700;font-variant-numeric:tabular-nums}
.cad-legend{position:absolute;left:10px;bottom:14px;font-size:12px;color:var(--ink2);background:rgba(255,255,255,.88);border-radius:8px;padding:4px 8px}
.cad-legend i{display:inline-block;width:10px;height:10px;border-radius:2px;margin:0 4px 0 8px;vertical-align:-1px}
.cad-pick{position:absolute;right:10px;bottom:62px;width:min(340px,calc(100% - 20px));max-height:calc(100% - 200px);overflow-y:auto;z-index:4;background:#fff;border-radius:12px;box-shadow:var(--shadow);padding:10px 12px;display:grid;gap:2px;font-size:14px;box-sizing:border-box}
.cad-pick[hidden]{display:none!important}
.cad-tip{position:absolute;z-index:5;pointer-events:none;max-width:280px;background:rgba(33,37,41,.92);color:#fff;border-radius:8px;padding:6px 9px;font-size:12.5px;line-height:1.35;display:grid;gap:1px;box-shadow:0 4px 14px rgba(0,0,0,.2)}.cad-tip[hidden]{display:none!important}.cad-tip b{font-size:13.5px}.cad-tip .muted{color:#ced4da}
.cad-pick .cmp{display:flex;gap:6px;align-items:baseline;width:100%;text-align:left;background:none;border:0;border-radius:6px;padding:3px 5px;font:inherit;font-size:13px;cursor:pointer;color:inherit}.cad-pick .cmp:hover{background:#e3fafc}.cad-pick .cmp .n{font-weight:700;min-width:26px}.cad-pick .cmp .a{color:#0057b8;font-size:12px;margin-left:auto;white-space:nowrap}
.cad-pick .cmps{max-height:180px;overflow-y:auto;margin:4px 0;border:1px solid var(--line);border-radius:8px;padding:2px}
tr[data-pid]:hover td{background:#e3fafc}.cad-pick>*{min-width:0}.cad-pick .row{flex-wrap:wrap;gap:6px}.cad-pick .btn{white-space:nowrap}.cad-pick .tiny{white-space:normal;overflow-wrap:anywhere}.cad-pick select{width:100%;min-width:0}
.cad-ptab{width:100%;border-collapse:collapse;font-size:13px}
.cad-ptab td,.cad-ptab th{padding:6px 4px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}
.cad-ptab th{font-size:11.5px;color:var(--ink3);text-transform:uppercase;letter-spacing:.04em}
.cad-ptab select{min-height:34px;padding:4px 6px;font-size:13px}
.cad-maptab{width:100%;border-collapse:collapse;font-size:13.5px;table-layout:fixed}
.cad-maptab td,.cad-maptab th{padding:6px 4px;border-bottom:1px solid var(--line);text-align:left;vertical-align:middle}
.cad-maptab td:first-child{overflow-wrap:anywhere}
.cad-maptab select{min-height:38px;padding:5px 6px;font-size:13px}
.cad-dirsel{min-height:40px;padding:6px 8px}
.el-tab input.el-in{min-height:32px;padding:4px 6px;font-size:12.5px;width:100%;min-width:70px}
.el-tab input[type=checkbox]{width:18px;height:18px;min-height:0}
.el-tab tr.off td{opacity:.5}
.chip.scan{background:#fff6bf;color:#6b5a00}
.cad-col{width:30px;height:24px!important;min-height:0!important;padding:0!important;border:1px solid var(--line);border-radius:6px;background:none;cursor:pointer;margin-top:4px}
.cad-save{margin-left:8px;color:#2f9e44;font-weight:600}.cad-save.err{color:var(--bad)}
.cad-sess{padding:4px 12px}.cad-sess-row{display:flex;gap:10px;align-items:center;justify-content:space-between;padding:10px 0;border-bottom:1px solid var(--line)}.cad-sess-row:last-child{border-bottom:0}
.wend{border:1px solid var(--line);background:#fff;border-radius:8px;padding:4px 7px;font:inherit;font-size:13px;cursor:pointer;min-height:32px;white-space:nowrap}
.wend:hover{border-color:var(--brand)}.wend.set{border-color:#2f9e44;background:#ebfbee}.wend.act{outline:2px solid var(--brand);outline-offset:1px}
.wend-rs{border:0;background:none;cursor:pointer;color:var(--ink3);font-size:15px;padding:2px 4px;min-height:32px}
tr.wpick td{background:#fff5f8}
@media(min-width:1700px){.cad-work{grid-template-columns:340px minmax(0,1fr) 440px;gap:18px}}
/* PC: Schrittliste, 3D-Ansicht und rechte Spalte bleiben stehen – Liste und rechte Spalte scrollen jeweils für sich */
@media(min-width:1181px){.cad-work>.cad-list,.cad-work>.cad-viewer,.cad-work>.cad-ins{position:sticky;top:calc(128px + var(--safe-t, 0px))}
  .cad-work-warn{max-height:72px;overflow:auto}
  .cad-work>.cad-ins{max-height:var(--cad-h, calc(100vh - 210px));overflow-y:auto;overscroll-behavior:contain;padding:2px 6px 12px 2px;scrollbar-gutter:stable}
  .cad-work>.cad-ins>.seg{position:sticky;top:0;z-index:3;box-shadow:0 6px 10px -6px rgba(0,0,0,.12)}
  .cad-work>.cad-list{overscroll-behavior:contain}}
@media(max-width:1180px){.cad-work{grid-template-columns:260px minmax(0,1fr)}.cad-work .cad-ins{grid-column:1/-1}}
@media(max-width:760px){.cad-work{display:flex;flex-direction:column}.cad-viewer{height:52vh;width:100%}.cad-list{max-height:none}.cad-legend{display:none}.cad-work>*{width:100%}}
`;
function ensureStyle() { if (!document.getElementById('cad-style')) { const s = document.createElement('style'); s.id = 'cad-style'; s.textContent = STYLE; document.head.appendChild(s); } }

let thumbs = new Map(), thumbTimer = null;
function scheduleThumbs() { clearTimeout(thumbTimer); thumbTimer = setTimeout(makeThumbs, 250); }
let thumbRun = 0;
async function makeThumbs() {
  if (!S.analyzed || !ROOT?.isConnected) return;
  const run = ++thumbRun; let okN = 0, blankN = 0;
  for (let i = 0; i < S.steps.length; i++) {
    if (run !== thumbRun || !ROOT?.isConnected) return;          // neuer Durchlauf gestartet
    const st = S.steps[i]; if (!st || thumbs.has(st.uid)) continue;
    while (performance.now() - lastInteract < 700) { await new Promise(r => setTimeout(r, 250)); if (run !== thumbRun || !ROOT?.isConnected) return; }   // nicht beim Drehen/Zoomen stören
    let cv;
    try { cv = renderTo(i, 192, 180); } catch (e) { diag(`Bild Schritt ${i + 1}: Fehler ${e.message}`); continue; }
    if (okN) okN++; else if (isBlank(cv)) blankN++; else okN++;   // Pixel-Prüfung (bremst) nur bis zum ersten Bild mit Inhalt
    thumbs.set(st.uid, cv.toDataURL('image/jpeg', 0.8));
    const li = $(`.cad-step[data-uid="${st.uid}"] img`, ROOT); if (li) li.src = thumbs.get(st.uid);
    applyStep(S.sel); await new Promise(r => setTimeout(r, 0));   // Oberfläche bleibt bedienbar
  }
  applyStep(S.sel); needRender = true;
  DIAG.thumbs = `${okN} mit Inhalt, ${blankN} leer`;
  diag(`Schrittbilder erzeugt: ${okN} mit Inhalt, ${blankN} leer`);
  if (blankN && !okN) { DIAG.blank = true; const d = $('#cad-diag', ROOT); if (d) d.open = true; }
}
/* Leeres Bild = nur Hintergrundfarbe */
function isBlank(cv) {
  try {
    const x = cv.getContext('2d'), d = x.getImageData(0, 0, cv.width, cv.height).data;
    const r0 = d[0], g0 = d[1], b0 = d[2];
    for (let i = 0; i < d.length; i += 4 * 7) if (Math.abs(d[i] - r0) + Math.abs(d[i + 1] - g0) + Math.abs(d[i + 2] - b0) > 12) return false;
    return true;
  } catch (e) { return false; }
}

function setRowHover(ids) {
  const same = ids.length === rowHover.size && ids.every(x => rowHover.has(x)); if (same) return;
  rowHover.clear(); ids.forEach(x => { if (S.parts[x]) rowHover.add(x); }); applyStep(S.sel); needRender = true;
}
function hlEvents(root) {
  if (root._cadHl) return; root._cadHl = true;
  const idsOf = (n) => n.dataset.hl.split(',').map(Number).filter(Number.isFinite);
  root.addEventListener('mouseover', e => { const n = e.target.closest?.('[data-hl]'); if (n && root.contains(n) && S.analyzed) setRowHover(idsOf(n)); });
  root.addEventListener('mouseout', e => { const n = e.target.closest?.('[data-hl]'); if (!n) return; const to = e.relatedTarget?.closest?.('[data-hl]'); if (!to && rowHover.size) setRowHover([]); });
  // Klick auf eine Zeile der Materialtabelle (nicht auf Bedienelemente) → Teil auswählen und Infos zeigen
  root.addEventListener('click', e => {
    const n = e.target.closest?.('tr[data-pid] [data-hl], tr[data-pid]'); if (!n || e.target.closest('select,input,button,a,label')) return;
    const ids = idsOf(n); picked.clear(); ids.forEach(x => picked.add(x)); rowHover.clear(); applyStep(S.sel); renderPickBox();
  });
}
export function mount(root, api) {
  ROOT = root; API = api; ensureStyle(); hlEvents(root); render();
  if (!root._cadTool) { root._cadTool = true; root.addEventListener('change', e => { if (e.target.id === 'cad-toolhl') { toolHL = e.target.value; toolOff.clear(); renderWork(); } }); }
  if (!root._cadSave) {                       // jede Änderung im Arbeitsbereich automatisch sichern
    root._cadSave = true;
    const kick = (e) => { if (S.analyzed && !e.target.closest?.('#cad-sessions')) setTimeout(() => { histTrack(); scheduleSave(); }, 0); };
    ['input', 'change', 'click'].forEach(t => root.addEventListener(t, kick));
  }
}

function render() {
  if (!ROOT) return;
  if (!S.analyzed) return renderStart();
  renderWork();
}

function renderStart() {
  ROOT.innerHTML = `
  <div class="stack">
    <div class="banner info"><b>Montageanleitung aus 3D-Modell</b><br><span class="small">STEP-Datei der Baugruppe und Stückliste laden. Die App schlägt eine Montagereihenfolge mit Bildern, Material und Texten vor. Danach übernimmst du sie als normale Anleitung und bearbeitest sie wie gewohnt.</span></div>
    <div class="cad-drops">
      <label class="cad-drop ${S.stepFile ? 'filled' : ''}" id="cad-d-step"><input type="file" id="cad-f-step" multiple accept=".step,.stp,.STEP,.STP">
        <span class="ic">🧊</span><b>3D-Modell (STEP)</b><span class="small muted">Pflicht · Export aus SolidWorks (.step/.stp)</span>
        <span class="file" id="cad-n-step">${S.stepFile ? esc(S.stepFile.name) + ' · ' + (S.stepFile.size / 1048576).toFixed(1) + ' MB' : ''}</span></label>
      <label class="cad-drop ${S.bomFile ? 'filled' : ''}" id="cad-d-bom"><input type="file" id="cad-f-bom" accept=".xlsx,.xlsm,.xls,.ods,.csv,.txt">
        <span class="ic">📋</span><b>Stückliste</b><span class="small muted">Empfohlen · .xlsx oder .csv mit Pos., Art.-Nr., Benennung, Menge (optional Drehmoment)</span>
        <span class="file" id="cad-n-bom">${S.bomFile ? esc(S.bomFile.name) : ''}</span></label>
    </div>
    ${extPanel()}
    <div class="row" style="gap:10px;align-items:flex-end;flex-wrap:wrap">
      <div style="flex:1 1 220px"><label class="f" for="cad-detail">Detailgrad</label>
        <select id="cad-detail">${DETAILS.map(([k, l]) => `<option value="${k}" ${S.detail === k ? 'selected' : ''}>${l}${k === 'auto' && S.stepFile ? ' – ' + DETAILS.find(d => d[0] === autoDetail(S.stepFile.size))[1] : ''}</option>`).join('')}</select></div>
      <p class="tiny" style="flex:2 1 260px;margin:0 0 4px">Große Dateien werden gröber eingelesen – für Montagebilder reicht das und spart viel Speicher. Bei Problemen „Grob“ wählen.</p>
    </div>
    <button class="btn primary block" id="cad-go" ${S.stepFile ? '' : 'disabled'} style="min-height:56px">Analyse starten</button>
    <div class="card" id="cad-prog" hidden>
      <div class="cad-prog-row" data-phase="wasm"><span class="d"></span><span>STEP-Leser laden</span><span class="v"></span></div>
      <div class="cad-prog-row" data-phase="read"><span class="d"></span><span>Modell einlesen</span><span class="v"></span></div>
      <div class="cad-prog-row" data-phase="prep"><span class="d"></span><span>Geometrie aufbereiten</span><span class="v"></span></div>
      <div class="cad-prog-row" data-phase="seq"><span class="d"></span><span>Demontage simulieren → Reihenfolge</span><span class="v"></span></div>
      <div class="cad-bar"><i id="cad-bar"></i></div>
    </div>
    <div class="banner" id="cad-err" hidden></div>
    ${DIAG.ev.length ? diagBlock(DIAG.failed) : ''}
    <div id="cad-sessions"></div>
    <div class="sect">So funktioniert's</div>
    <div class="card cad-how">
      <div><b>1 · Zuordnen</b><span class="small muted">STEP-Teile werden über Art.-Nr. und Benennung den Stücklistenpositionen zugeordnet.</span></div>
      <div><b>2 · Reihenfolge</b><span class="small muted">Jedes Teil wird auf freie Bahn geprüft. Umgekehrte Demontage = Montage, Schrauben und Schellen nach ihrem Bauteil.</span></div>
      <div><b>3 · Übernehmen</b><span class="small muted">Prüfen, umsortieren, dann als Anleitung anlegen – mit Bildern, Material, Werkzeug. Export als PowerPoint wie gewohnt.</span></div>
    </div>
    <p class="tiny">Alles läuft lokal im Browser, Modell und Stückliste verlassen das Gerät nicht. Für größere Modelle einen PC verwenden.</p>
  </div>`;
  const bind = (zoneId, inputId, cb) => {
    const z = $('#' + zoneId, ROOT), inp = $('#' + inputId, ROOT);
    z.addEventListener('dragover', e => { e.preventDefault(); e.stopPropagation(); z.classList.add('over'); });
    z.addEventListener('dragleave', () => z.classList.remove('over'));
    z.addEventListener('drop', e => { e.preventDefault(); e.stopPropagation(); z.classList.remove('over'); const f = e.dataTransfer.files; if (f.length) cb(f); });
    inp.addEventListener('change', () => { const f = inp.files; if (f.length) cb(f); });
  };
  bind('cad-d-step', 'cad-f-step', fs => chooseStep(fs));
  $('#cad-f-dir', ROOT)?.addEventListener('change', e => addExtFiles(e.target.files));
  $('#cad-f-ext', ROOT)?.addEventListener('change', e => addExtFiles(e.target.files));
  const ep = $('.cad-ext', ROOT);
  if (ep) { ep.addEventListener('dragover', e => { e.preventDefault(); ep.classList.add('over'); }); ep.addEventListener('drop', e => { e.preventDefault(); addExtFiles(e.dataTransfer.files); }); }
  bind('cad-d-bom', 'cad-f-bom', fs => { S.bomFile = fs[0]; renderStart(); });
  $('#cad-go', ROOT).addEventListener('click', analyze);
  $('#cad-detail', ROOT)?.addEventListener('change', e => { S.detail = e.target.value; });
  renderSessions();
}

function kindChip(st) {
  if (st.kind === 'wire') return '<span class="chip scan">⚡ Elektro</span>';
  return st.kind === 'base' ? '<span class="chip">Grundteil</span>' : st.kind === 'sub' ? '<span class="chip warn">Vormontage</span>' : st.kind === 'fast' ? '<span class="chip brand">Verbindung</span>' : '';
}
function mapStatus() {
  const names = [...new Set(S.parts.map(p => p.name))];
  let unmatched = 0, qtyDiff = 0; const perRow = new Map();
  for (const n of names) { const i = S.match[n]; const c = S.parts.filter(p => p.name === n).length; if (i >= 0) perRow.set(i, (perRow.get(i) || 0) + c); else unmatched++; }
  if (S.bom) S.bom.rows.forEach((b, i) => { const c = perRow.get(i) || 0; if (c && c !== b.qty) qtyDiff++; });
  return { names, unmatched, qtyDiff, perRow };
}
let insTab = 'step';
// Scrollpositionen (Seite, Schrittliste, Bearbeitungsspalte) über einen Neuaufbau retten
function scrollState() {
  const out = []; let n = ROOT;
  while (n) { if (n.scrollTop) out.push([n, n.scrollTop]); n = n.parentElement; }
  const se = document.scrollingElement; if (se && se.scrollTop && !out.some(x => x[0] === se)) out.push([se, se.scrollTop]);
  const list = $('#cad-list', ROOT), ins = $('.cad-ins', ROOT); return { out, list: list ? list.scrollTop : 0, ins: ins ? ins.scrollTop : 0 };
}
function restoreScroll(k) {
  if (!k) return;
  k.out.forEach(([n, t]) => { n.scrollTop = t; });
  const list = $('#cad-list', ROOT); if (list) list.scrollTop = k.list;
  const ins = $('.cad-ins', ROOT); if (ins) ins.scrollTop = k.ins;
}
// ausgewählten Schritt in der Liste sichtbar machen – nur die Liste scrollen, nicht die Seite
function revealSel() {
  const list = $('#cad-list', ROOT), li = $(`.cad-step[data-i="${S.sel}"]`, ROOT); if (!list || !li) return;
  if (list.scrollHeight <= list.clientHeight) return;
  const top = li.offsetTop - list.offsetTop, bot = top + li.offsetHeight;
  if (top < list.scrollTop) list.scrollTop = top - 4; else if (bot > list.scrollTop + list.clientHeight) list.scrollTop = bot - list.clientHeight + 4;
}
function refreshSel() {
  $$('.cad-step', ROOT).forEach(li => li.classList.toggle('sel', +li.dataset.i === S.sel));
  revealSel(); renderIns(); updateHead(); showStep(S.sel); updateUnhide();
}
// PC: Arbeitsbereich genau in den sichtbaren Bereich einpassen – die Seite selbst muss nicht scrollen,
// Schrittliste und rechte Spalte scrollen für sich, die 3D-Ansicht bleibt immer ganz zu sehen.
function fitWork() {
  const w = ROOT && $('.cad-work', ROOT); if (!w) return;
  if (innerWidth < 1181) { w.style.removeProperty('--cad-h'); return; }
  const top = w.getBoundingClientRect().top + (document.scrollingElement?.scrollTop || 0);
  const bar = document.querySelector('.bottom')?.offsetHeight || 70;
  w.style.setProperty('--cad-h', Math.max(380, Math.floor(innerHeight - top - bar - 14)) + 'px');
}
if (typeof window !== 'undefined') window.addEventListener('resize', () => { clearTimeout(fitWork.t); fitWork.t = setTimeout(fitWork, 80); });
function renderWork() {
  const keepScroll = ROOT && $('#cad-list', ROOT) ? scrollState() : null;
  const st = mapStatus();
  const warn = [...S.warnings];
  if (S.bom && st.unmatched) warn.push(st.unmatched + ' STEP-Teil(e) ohne Stücklistenposition – siehe „Zuordnung“.');
  if (S.bom && st.qtyDiff) warn.push(st.qtyDiff + ' Position(en) mit abweichender Menge zwischen Modell und Stückliste.');
  ROOT.innerHTML = `
  <div style="margin-bottom:12px"><div style="font-weight:700;font-size:17px">${esc(S.meta.title)}</div><div class="tiny">${esc(S.meta.art)}${S.meta.art ? ' · ' : ''}${S.parts.length} Teile · ${S.steps.length} Schritte<span id="cad-save" class="cad-save" aria-live="polite"></span></div></div>
  ${warn.length ? `<div class="warnbox cad-work-warn" style="margin-bottom:12px">⚠ ${warn.map(esc).join('<br>⚠ ')}</div>` : ''}
  <div class="cad-work">
    <div class="cad-list ${toolHL ? 'tool-on' : ''}" id="cad-list">${multiBar()}${toolBar()}${S.steps.map((s, i) => { const hl = toolHL && hasTool(s, toolHL); return `
      <div class="cad-step ${i === S.sel ? 'sel' : ''} ${hl ? 'tool-hl' : ''} ${stepSel.has(s.uid) ? 'multi' : ''}" draggable="true" data-i="${i}" data-uid="${s.uid}">
        <span class="num">${hl ? `<input type="checkbox" class="tool-chk" data-cad="toolchk" data-uid="${s.uid}" ${toolOff.has(s.uid) ? '' : 'checked'} aria-label="Schritt ${i + 1} mitbündeln">` : ''}${i + 1}</span><img alt="" src="${thumbs.get(s.uid) || ''}">
        <div style="min-width:0"><div class="t">${esc(s.title)}</div><div class="chips" style="margin-top:3px">${kindChip(s)}${s.kind === 'wire' ? `<span class="chip">${wiresOf(s).length} Ader${wiresOf(s).length === 1 ? '' : 'n'}</span>` : `<span class="chip">${s.parts.length} Teil${s.parts.length === 1 ? '' : 'e'}</span>`}${toolsOf(s).length ? `<span class="chip" title="${esc(toolsOf(s).join(', '))}">🔧 ${esc(toolsOf(s)[0].length > 14 ? toolsOf(s)[0].slice(0, 13) + '…' : toolsOf(s)[0])}</span>` : ''}${s.cam ? '<span class="chip">📷 Ansicht</span>' : ''}${s.hide?.length ? `<span class="chip" title="In diesem Schritt ausgeblendete Teile">🙈 ${s.hide.length}</span>` : ''}${s.view && s.kind !== 'wire' && s.kind !== 'base' && (s.dir >= 0 || s.view === 'fan') ? `<span class="chip">${s.view === 'explode' ? '➜ Pfeil' : s.view === 'fan' ? '✳ Explosion' : '■ eingebaut'}</span>` : ''}</div></div>
        <div class="mv"><button data-cad="up" data-i="${i}" ${i === 0 ? 'disabled' : ''} aria-label="Nach oben">▲</button><button data-cad="down" data-i="${i}" ${i === S.steps.length - 1 ? 'disabled' : ''} aria-label="Nach unten">▼</button></div>
      </div>`; }).join('')}</div>
    <div class="banner" id="cad-gpu" ${gpuLost ? '' : 'hidden'} style="grid-column:1/-1">Der Grafikspeicher reicht für dieses Modell nicht – Bilder und 3D-Ansicht bleiben leer. Bitte „Andere Dateien“ wählen, Detailgrad <b>„Grob“</b> einstellen und die Analyse erneut starten.</div>
    <div class="cad-viewer" id="cad-viewer">
      <div class="cad-frame" id="cad-frame" hidden aria-hidden="true"><span>Folienbild</span></div>
      <div class="cad-vtop">
        <div class="cad-vtitle"><div class="k" id="cad-vk"></div><div class="h" id="cad-vh"></div></div>
        <div class="cad-tools">
          <button class="cad-tg" data-cad="explode" aria-pressed="${S.meta.explode}" title="Pfeilansicht für alle Schritte ein/aus – einzelne Schritte rechts unter „Bild“ umstellen">Explosion</button>
          <button class="cad-tg" data-cad="ghost" aria-pressed="${S.meta.ghost}">Folgeteile</button>
          <button class="cad-tg" data-cad="placedview" aria-pressed="${(S.meta.placedView || 'show') !== 'show'}" title="Bereits verbaute Teile durchsichtig machen oder ausblenden – z. B. um unter Abdeckungen zu sehen (nur in der Ansicht, nicht im Folienbild)">${PV_LABEL[S.meta.placedView || 'show']}</button>
          <button class="cad-tg" data-cad="unhide-st" id="cad-unhide-st" ${(S.steps[S.sel]?.hide || []).length ? '' : 'hidden'} title="Die nur in diesem Schritt ausgeblendeten Teile wieder zeigen">👁 Schritt: ${(S.steps[S.sel]?.hide || []).length} einblenden</button>
          <button class="cad-tg" data-cad="unhide" id="cad-unhide" ${hiddenParts.size ? '' : 'hidden'} title="In allen Schritten ausgeblendete Teile wieder zeigen">👁 ${hiddenParts.size} einblenden</button>
          <button class="cad-tg" data-cad="camsave">Ansicht merken</button>
          <button class="cad-tg" data-cad="camauto">Auto</button>
          <button class="cad-tg" data-cad="frame" aria-pressed="${S.meta.frame !== false}" title="Rahmen zeigen, welcher Ausschnitt aufs Folienbild kommt">▭ Folie</button>
          <button class="cad-tg" data-cad="undo" title="Rückgängig (Strg+Z)" aria-label="Rückgängig" style="font-size:18px" ${HIST.undo.length ? '' : 'disabled'}>↶</button>
          <button class="cad-tg" data-cad="redo" title="Wiederholen (Strg+Y)" aria-label="Wiederholen" style="font-size:18px" ${HIST.redo.length ? '' : 'disabled'}>↷</button>
        </div>
      </div>
      <div class="cad-legend"><i style="background:${ACCENT}"></i>neu im Schritt<i style="background:#a9b1ba"></i>bereits montiert<i style="background:${ARROW}"></i>Montagerichtung</div>
      <div class="cad-nav"><button data-cad="prev" aria-label="Vorheriger Schritt">‹</button><span id="cad-pos"></span><button data-cad="next" aria-label="Nächster Schritt">›</button></div>
      <div class="cad-pick" id="cad-pick" hidden></div><div class="cad-tip" id="cad-tip" hidden></div>
    </div>
    <div class="cad-ins">
      <div class="seg" style="margin-bottom:10px"><button class="${insTab === 'step' ? 'on' : ''}" data-cad="ins:step">Schritt</button><button class="${insTab === 'map' ? 'on' : ''}" data-cad="ins:map">Zuordnung${S.bom && st.unmatched ? ' <span class="n" style="background:var(--warn)">!</span>' : ''}</button><button class="${insTab === 'elec' ? 'on' : ''}" data-cad="ins:elec">⚡ Elektro</button><button class="${insTab === 'opt' ? 'on' : ''}" data-cad="ins:opt">Optionen</button></div>
      <div id="cad-ins"></div>
    </div>
  </div>
  ${diagBlock(DIAG.blank)}
  <div class="bottom"><div class="bottom-in"><button class="btn" data-cad="close" title="Stand ist gespeichert – später unter „Angefangene Projekte“ weiterarbeiten">Schließen</button><button class="btn primary" data-cad="takeover">Als Anleitung übernehmen</button></div></div>`;
  attachViewer($('#cad-viewer', ROOT));
  renderIns(); updateHead(); showStep(S.sel);
  fitWork(); restoreScroll(keepScroll); revealSel();
  if (S.steps.some(s => !thumbs.has(s.uid))) requestAnimationFrame(makeThumbs);   // fehlende Bilder (neu oder geändert) erzeugen
  bindList();
}
function updateHead() {
  const st = S.steps[S.sel]; if (!st) return;
  const k = $('#cad-vk', ROOT); if (k) k.textContent = 'Schritt ' + (S.sel + 1) + (st.kind === 'sub' ? ' · Vormontage' : st.kind === 'base' ? ' · Grundteil' : '');
  const h = $('#cad-vh', ROOT); if (h) h.textContent = st.title;
  const p = $('#cad-pos', ROOT); if (p) p.textContent = (S.sel + 1) + ' / ' + S.steps.length;
}
function renderIns() {
  const el = $('#cad-ins', ROOT); if (!el) return;
  if (insTab === 'map') return renderMap(el);
  if (insTab === 'opt') return renderOpt(el);
  if (insTab === 'elec') return renderElec(el);
  const st = S.steps[S.sel]; if (!st) { el.innerHTML = ''; return; }
  if (st.kind === 'wire') return renderWireIns(el, st);
  const groups = stepGroups(st); const mats = stepMaterials(st);
  const cut = (t) => t.length > 34 ? t.slice(0, 33) + '…' : t;
  const stepOpts = `<option value="${S.sel}" selected>Schritt ${S.sel + 1} (hier)</option>
    <optgroup label="Als neuen Schritt einfügen"><option value="new:after">→ neuer Schritt ${S.sel + 2} (danach)</option><option value="new:before">→ neuer Schritt ${S.sel + 1} (davor)</option><option value="new:end">→ neuer Schritt ${S.steps.length + 1} (ganz am Ende)</option></optgroup>
    <optgroup label="Zu bestehendem Schritt hinzufügen">${S.steps.map((s, i) => s.kind === 'wire' || i === S.sel ? '' : `<option value="${i}">Schritt ${i + 1} – ${esc(cut(s.title || ''))}</option>`).join('')}</optgroup>`;
  el.innerHTML = `<div class="card stack">
    <div><label class="f" for="cad-ti">Überschrift</label><input id="cad-ti" value="${esc(st.title)}" maxlength="70"></div>
    <div><label class="f" for="cad-tx">Montageanweisung <span class="tiny">(jede Zeile = ein Punkt)</span></label><textarea id="cad-tx" rows="4">${esc(st.text)}</textarea>
      <div class="tiny" style="margin-top:4px">${st.auto ? 'Automatisch erzeugt – passt sich beim Umsortieren an.' : 'Manuell bearbeitet.'} <button class="btn ghost sm" data-cad="regen" style="min-height:28px;padding:0 6px">neu erzeugen</button></div></div>
    <div class="grid2">
      <div><label class="f" for="cad-to">Werkzeug</label><input id="cad-to" value="${esc(st.tools)}" placeholder="z. B. Torx TX20"></div>
      <div><label class="f" for="cad-dir">Montagerichtung</label><select id="cad-dir" class="cad-dirsel"><option value="-1">keine</option>${DIRWORD[S.meta.upAxis].map((w, i) => `<option value="${i}" ${st.dir === i ? 'selected' : ''}>${w.replace('von ', 'Von ')}</option>`).join('')}</select></div>
    </div>
    <div><span class="f" id="cad-vw-l">Bild</span>${(() => {
      const nG = fanGroups(st).length, cur = st.view || (S.meta.explode ? 'explode' : 'final');
      const opts = [];
      if (st.kind !== 'base' && st.dir >= 0) opts.push(['explode', '➜ Mit Pfeil']);
      if (st.kind !== 'base' && nG >= 2) opts.push(['fan', '✳ Explosionszeichnung']);
      if (!opts.length) return '<div class="tiny">Ohne Montagerichtung wird das Teil in Einbaulage gezeigt.</div>';
      opts.push(['final', '■ Eingebaut']);
      const eff = opts.some(o => o[0] === cur) ? cur : 'final';
      return `<div class="seg" role="group" aria-labelledby="cad-vw-l">${opts.map(([v, t]) => `<button class="${eff === v ? 'on' : ''}" aria-pressed="${eff === v}" data-cad="view:${v}">${t}</button>`).join('')}</div>
      <div class="tiny" style="margin-top:4px">${st.view === 'fan' ? 'Die ' + nG + ' Komponenten werden einzeln aufgefächert gezeigt (Baugruppen bleiben zusammen).' : st.view ? 'Für diesen Schritt festgelegt.' : 'Folgt dem Schalter „Explosion“ (gilt für alle Schritte).'}</div>`;
    })()}</div>
    <div><label class="f" for="cad-no">Wichtiger Hinweis</label><textarea id="cad-no" rows="2" placeholder="z. B. Kabel vorher durchführen, Gewinde sichern">${esc(st.note)}</textarea></div>
  </div>
  <div class="sect" style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">Material in diesem Schritt
    ${groups.length > 1 || st.colors ? `<span style="flex:1"></span><span class="row" style="gap:4px"><button class="btn sm ghost" data-cad="contrast" style="min-height:30px" title="Jede Teileart in diesem Schritt bekommt eine eigene Farbe">🎨 Kontrastfarben</button>${st.colors ? '<button class="btn sm ghost" data-cad="colreset" style="min-height:30px">↺ Standard</button>' : ''}</span>` : ''}</div>
  <div class="card" style="padding:8px 12px"><table class="cad-ptab"><thead><tr><th title="In der Anleitung zeigen">👁</th><th>Anz.</th><th>Bezeichnung</th><th>Schritt</th></tr></thead><tbody>
    ${mats.filter(r => r.unit).map(r => `<tr class="${r.show ? '' : 'mat-off'}"><td><input type="checkbox" class="mat-vis" data-matvis="${esc(r.key)}" ${r.show ? 'checked' : ''} aria-label="In der Anleitung zeigen"></td><td><b>${r.qty}×</b></td><td>📦 ${esc(r.label)}<div class="tiny" style="color:#0057b8;font-weight:600">${r.bom ? esc(r.bom.art) : 'Unterbaugruppe · ohne Art.-Nr.'}</div></td><td class="tiny">als Einheit</td></tr>`).join('')}
    ${groups.map((g, gi) => { const r = mats.find(x => !x.unit && x.key === groupOf(S.parts[g.ids[0]])) || { show: true, key: '' }; return g.ids.map((id, k) => `<tr class="${r.show ? '' : 'mat-off'}" data-pid="${id}" data-hl="${id}" title="Zeigen: im 3D hervorheben · Klick: auswählen">${k === 0 ? `<td rowspan="${g.ids.length}"><input type="checkbox" class="mat-vis" data-matvis="${esc(r.key)}" ${r.show ? 'checked' : ''} aria-label="In der Anleitung zeigen"></td><td rowspan="${g.ids.length}"><b>${g.ids.length}×</b><br><input type="color" class="cad-col" data-gcol="${g.ids.join(',')}" value="${st.colors?.[g.ids[0]] || CONTRAST[0]}" title="Farbe dieser Teile im Bild" aria-label="Farbe für ${esc(g.label)}"></td><td rowspan="${g.ids.length}" data-hl="${g.ids.join(',')}" style="cursor:pointer">${esc(g.label)}<div class="tiny" style="color:#0057b8;font-weight:600">${g.bom ? esc(g.bom.art) : 'ohne Art.-Nr.'}</div></td>` : ''}<td><select data-move="${id}" aria-label="Teil verschieben">${stepOpts}</select>${unitsTouching([id]).length ? `<button class="btn sm ghost" data-cad="unitrm" data-id="${id}" style="min-height:28px;margin-top:3px" title="Aus der Baugruppe lösen – eigener Schritt direkt danach">⤴ aus Baugruppe lösen</button>` : ''}</td></tr>`).join(''); }).join('')}
  </tbody></table>${mats.some(r => !r.show) ? `<div class="tiny" style="margin-top:6px">Ausgegraute Zeilen (ohne Häkchen) erscheinen nicht in der Materialliste der Anleitung.</div>` : ''}</div>
  ${(() => { const g = st.main !== undefined && unitList().find(u => u.main === st.main); if (!g) return ''; const ch = (S.meta.children || {})[g.key];
    return `<div class="banner info" style="margin-top:10px;display:flex;gap:8px;align-items:center;flex-wrap:wrap"><span style="flex:1;min-width:180px">${g.kind === 'user' ? '📦' : '🧩'} <b>${esc(g.name)}</b> ist eine Baugruppe (${g.ids.length} Teile) – in der Stückliste eine Zeile${unitArt(g) ? ' (' + esc(unitArt(g)) + ')' : ''}.</span>
      ${ch ? `<button class="btn sm" data-cad="unit-open" data-id="${ch}">Ihre Anleitung öffnen</button>` : `<button class="btn sm" data-cad="unit-spin" data-key="${esc(g.key)}">➜ Als eigene Anleitung entkoppeln</button>`}</div>`; })()}
  <div class="row" style="margin-top:10px;flex-wrap:wrap">
    <button class="btn sm" data-cad="merge" ${S.sel === 0 ? 'disabled' : ''}>Mit vorherigem zusammenfassen</button>
    <button class="btn sm" data-cad="tostart" ${S.sel <= 1 ? 'disabled' : ''} title="Direkt nach dem Grundteil einordnen">⤒ An den Anfang</button>
    <button class="btn sm" data-cad="toend" ${S.sel === S.steps.length - 1 ? 'disabled' : ''}>⤓ Ans Ende</button>
    ${unitList().length && !(st.main !== undefined && unitList().some(u => u.main === st.main)) ? '<button class="btn sm" data-cad="stepunit" title="Diesen Schritt zu einer Baugruppe hinzufügen">📦 Zu Baugruppe …</button>' : ''}
    <button class="btn sm danger" data-cad="delstep">🗑 Schritt löschen</button>
  </div>
  <p class="tiny">Tipp: Im 3D-Bild ein Teil antippen, um es in diesen Schritt zu holen. Schritte per Ziehen oder ▲▼ umsortieren.</p>`;
  const on = (id, ev, fn) => $('#' + id, el).addEventListener(ev, fn);
  on('cad-ti', 'input', e => { st.title = e.target.value; st.auto = false; updateHead(); const t = $(`.cad-step[data-uid="${st.uid}"] .t`, ROOT); if (t) t.textContent = st.title; });
  on('cad-tx', 'input', e => { st.text = e.target.value; st.auto = false; });
  on('cad-to', 'input', e => { st.tools = e.target.value; st.toolsEdited = true; });
  on('cad-to', 'change', () => renderWork());   // Werkzeug-Chips und Hervorhebung auffrischen
  on('cad-no', 'input', e => { st.note = e.target.value; st.noteEdited = true; });
  on('cad-dir', 'change', e => { st.dir = +e.target.value; st.cam = null; afterChange(); });
  $$('input[data-matvis]', el).forEach(c => c.addEventListener('change', () => { st.matVis = st.matVis || {}; st.matVis[c.dataset.matvis] = c.checked; renderIns(); }));
  $$('input[data-gcol]', el).forEach(inp => {
    const apply = (final) => { st.colors = st.colors || {}; inp.dataset.gcol.split(',').forEach(id => { st.colors[+id] = inp.value; }); applyStep(S.sel); if (final) { thumbs.delete(st.uid); scheduleThumbs(); renderIns(); } };
    inp.addEventListener('input', () => apply(false)); inp.addEventListener('change', () => apply(true));
  });
  $$('select[data-move]', el).forEach(s => s.addEventListener('change', e => { const v = e.target.value; movePart(+e.target.dataset.move, v.startsWith('new') ? v : +v); }));
}
// Aderende in der Tabelle: antippen = Anschluss im 3D genau setzen; 📍 = gesetzt
function endBtn(c, side) {
  const e = c[side]; if (e.kind === 'ext') return esc(short(e));
  const set = c.pos && c.pos[side]; const act = pickMode && pickMode.mode === 'wire' && pickMode.conn === c.id && pickMode.side === side;
  return `<button class="wend ${set ? 'set' : ''} ${act ? 'act' : ''}" data-cad="wire-pos" data-id="${c.id}" data-side="${side}" title="Anschluss im 3D-Bild genau setzen">${esc(short(e))} <span aria-hidden="true">${set ? '📍' : '⌖'}</span></button>${set ? `<button class="wend-rs" data-cad="wire-posrs" data-id="${c.id}" data-side="${side}" title="Gesetzte Position entfernen" aria-label="Position zurücksetzen">↺</button>` : ''}`;
}
function renderWireIns(el, st) {
  const ws = wiresOf(st);
  const pm = pickMode && pickMode.mode === 'wire' ? elecInit().conns.find(x => x.id === pickMode.conn) : null;
  el.innerHTML = `${pm ? `<div class="banner info" style="margin-bottom:10px"><b>${esc(short(pm[pickMode.side]))}:</b> Anschlussstelle im 3D-Bild antippen – der rote Punkt zeigt, wo das Ende landet (vorher heranzoomen). <button class="btn sm ghost" data-cad="el-pickcancel">Abbrechen</button></div>` : ''}
  <div class="card stack">
    <div><label class="f" for="cad-ti">Überschrift</label><input id="cad-ti" value="${esc(st.title)}" maxlength="70"></div>
    <div><label class="f" for="cad-tx">Montageanweisung <span class="tiny">(jede Zeile = ein Punkt)</span></label><textarea id="cad-tx" rows="5">${esc(st.text)}</textarea>
      <div class="tiny" style="margin-top:4px">${st.auto ? 'Automatisch aus dem Schaltplan erzeugt.' : 'Manuell bearbeitet.'} <button class="btn ghost sm" data-cad="regen" style="min-height:28px;padding:0 6px">neu erzeugen</button></div></div>
    <div><label class="f" for="cad-to">Werkzeug</label><input id="cad-to" value="${esc(st.tools)}" placeholder="z. B. Schraubendreher 0,6 × 3,5"></div>
    <div><label class="f" for="cad-no">Wichtiger Hinweis</label><textarea id="cad-no" rows="2">${esc(st.note)}</textarea></div>
  </div>
  <div class="sect">Verkabelung in diesem Schritt</div>
  <div class="card" style="padding:8px 12px"><table class="cad-ptab"><thead><tr><th>von</th><th>nach</th><th>Ader</th><th></th></tr></thead><tbody>
    ${ws.map(c => `<tr class="${pickMode && pickMode.conn === c.id ? 'wpick' : ''}"><td>${endBtn(c, 'a')}</td><td>${endBtn(c, 'b')}</td><td>${esc(adern(c) || '–')}</td><td><button class="x" data-cad="wire-rm" data-id="${c.id}" aria-label="Aus Schritt entfernen" style="width:30px;height:30px">×</button></td></tr>`).join('')}
  </tbody></table></div>
  <div class="row" style="margin-top:10px;flex-wrap:wrap"><button class="btn sm" data-cad="tostart" ${S.sel <= 1 ? 'disabled' : ''}>⤒ An den Anfang</button><button class="btn sm" data-cad="toend" ${S.sel === S.steps.length - 1 ? 'disabled' : ''}>⤓ Ans Ende</button><button class="btn sm danger" data-cad="delstep">🗑 Schritt löschen</button></div>
  <div class="sect">Lupen im Folienbild</div>
  <div class="card stack">
    <label class="row" style="gap:8px;cursor:pointer"><input type="checkbox" id="cad-loupe" ${st.loupes !== false ? 'checked' : ''} style="width:18px;height:18px;min-height:0"> 🔍 Aderenden vergrößert zeigen</label>
    ${st.loupes !== false ? `<div class="row" style="gap:8px;flex-wrap:wrap">
      <label class="tiny" for="cad-lz">Vergrößerung</label><select id="cad-lz" style="width:auto;min-height:34px">${[2, 3, 4, 6, 8, 12].map(z => `<option value="${z}" ${(st.loupeZoom || 4) === z ? 'selected' : ''}>${z}×</option>`).join('')}</select>
      <label class="tiny" for="cad-ls">Größe</label><select id="cad-ls" style="width:auto;min-height:34px">${[['0.24', 'klein'], ['0.3', 'mittel'], ['0.38', 'groß']].map(([v, t]) => `<option value="${v}" ${String(st.loupeSize || 0.3) === v ? 'selected' : ''}>${t}</option>`).join('')}</select></div>
    <img id="cad-lprev" alt="Vorschau Folienbild" style="width:100%;border-radius:8px;border:1px solid var(--line);background:#fff;min-height:120px">
    <div class="tiny">Vorschau des Folienbilds. Nah beieinanderliegende Enden teilen sich eine Lupe (höchstens 4). Lupen sitzen dort, wo im Bild am wenigsten Modell ist. Den Bildausschnitt bestimmt „Ansicht merken“.</div>` : ''}
  </div>
  <label class="row tiny" style="gap:8px;margin-top:8px;cursor:pointer"><input type="checkbox" id="cad-wfocus" ${S.meta.wireFocus !== false ? 'checked' : ''} style="width:18px;height:18px;min-height:0"> Übrige Teile beim Bearbeiten ausblenden (Folienbild zeigt sie weiterhin)</label>
  <p class="tiny"><span style="color:${SRC_COL};font-weight:700">■ Gerät</span> · <span style="color:${DST_COL};font-weight:700">■ Klemme</span> · Am Anschluss ein kurzes Aderstück in der eingetragenen Aderfarbe (ohne Angabe gelb). Aderenden lassen sich im 3D-Bild mit der Maus an die richtige Stelle ziehen – sie rasten nur auf dem zugeordneten Gerät bzw. der Klemme ein. Fehlt eine Klemme im Modell, im Reiter „⚡ Elektro“ ihre Position setzen.</p>`;
  const on = (id, ev, fn) => $('#' + id, el).addEventListener(ev, fn);
  on('cad-wfocus', 'change', e => { S.meta.wireFocus = e.target.checked; applyStep(S.sel); needRender = true; });
  const loupeChanged = () => { thumbs.delete(st.uid); scheduleThumbs(); renderIns(); };
  on('cad-loupe', 'change', e => { st.loupes = e.target.checked; loupeChanged(); });
  $('#cad-lz', el)?.addEventListener('change', e => { st.loupeZoom = +e.target.value; loupeChanged(); });
  $('#cad-ls', el)?.addEventListener('change', e => { st.loupeSize = +e.target.value; loupeChanged(); });
  if ($('#cad-lprev', el)) {                       // Vorschau etwas verzögert, damit schnelle Änderungen nicht jedes Mal neu zeichnen
    clearTimeout(renderWireIns.t);
    renderWireIns.t = setTimeout(() => { const im = $('#cad-lprev', ROOT); if (!im || S.steps[S.sel] !== st) return;
      try { const cv = renderTo(S.sel, 640, 600, '#ffffff'); applyStep(S.sel); im.src = cv.toDataURL('image/jpeg', 0.85); } catch (e) { console.warn(e); } }, 250);
  }
  on('cad-ti', 'input', e => { st.title = e.target.value; st.auto = false; updateHead(); const t = $(`.cad-step[data-uid="${st.uid}"] .t`, ROOT); if (t) t.textContent = st.title; });
  on('cad-tx', 'input', e => { st.text = e.target.value; st.auto = false; });
  on('cad-to', 'input', e => { st.tools = e.target.value; st.toolsEdited = true; });
  on('cad-to', 'change', () => renderWork());   // Werkzeug-Chips und Hervorhebung auffrischen
  on('cad-no', 'input', e => { st.note = e.target.value; st.noteEdited = true; });
}
function renderMap(el) {
  if (!S.bom) { el.innerHTML = '<div class="card"><p class="small muted" style="margin:0">Keine Stückliste geladen – die Benennungen kommen aus den STEP-Teilenamen, Artikelnummern fehlen.</p></div>'; return; }
  const st = mapStatus();
  const opts = (cur) => '<option value="-1">— keine —</option>' + S.bom.rows.map((b, i) => `<option value="${i}" ${i === cur ? 'selected' : ''}>${esc(b.pos)} · ${esc(b.name)}</option>`).join('');
  const missing = S.bom.rows.filter((b, i) => !st.perRow.get(i));
  el.innerHTML = `<div class="card" style="padding:8px 12px"><table class="cad-maptab"><colgroup><col style="width:42%"><col style="width:32px"><col><col style="width:44px"></colgroup>
    <thead><tr><th>STEP-Teil</th><th>Anz.</th><th>Position</th><th></th></tr></thead><tbody>
    ${st.names.map(n => {
      const i = S.match[n]; const c = S.parts.filter(p => p.name === n).length;
      const b = i >= 0 ? S.bom.rows[i] : null; const tot = i >= 0 ? st.perRow.get(i) : 0;
      const chip = !b ? '<span class="chip warn">fehlt</span>' : tot === b.qty ? '<span class="chip" style="background:var(--ok-soft);color:var(--ok)">✓</span>' : `<span class="chip warn" title="Modell ${tot} / Stückliste ${b.qty}">${tot}/${b.qty}</span>`;
      return `<tr><td>${esc(cleanName(n))}</td><td>${c}</td><td><select data-map="${esc(n)}">${opts(i)}</select></td><td>${chip}</td></tr>`;
    }).join('')}</tbody></table></div>
    ${missing.length ? `<p class="small"><b>Nur in der Stückliste:</b> ${missing.map(b => esc(b.pos + ' ' + b.name)).join(', ')}</p>` : ''}
    <button class="btn block" data-cad="reseq" style="margin-top:10px">Reihenfolge neu berechnen</button>
    <p class="tiny">Überschreibt Schrittfolge und Texte.</p>`;
  $$('select[data-map]', el).forEach(s => s.addEventListener('change', e => { S.match[e.target.dataset.map] = +e.target.value; regenTexts(); renderWork(); }));
}
function renderOpt(el) {
  el.innerHTML = `<div class="card stack">
    <div><label class="f" for="cad-up">Oben im Modell</label><select id="cad-up" class="cad-dirsel"><option value="z" ${S.meta.upAxis === 'z' ? 'selected' : ''}>+Z ist oben (vorne = −Y)</option><option value="y" ${S.meta.upAxis === 'y' ? 'selected' : ''}>+Y ist oben (SolidWorks-Standard)</option></select>
      <div class="tiny" style="margin-top:4px">Bestimmt „von oben / von vorne“ und die Kameraansicht.</div></div>
    <div><label class="f" for="cad-mt">Produkt (für die Anleitung)</label><input id="cad-mt" value="${esc(S.meta.title)}"></div>
    <div><label class="f" for="cad-ma">Artikelnummer / Variante</label><input id="cad-ma" value="${esc(S.meta.art)}"></div>
  </div>
  ${unitsPanel()}
  <div class="sect">Zusammengehörige Teile</div>
  <div class="card stack">
    <label class="row" style="gap:8px;cursor:pointer;align-items:flex-start"><input type="checkbox" id="cad-pem" ${S.meta.pemJoin !== false ? 'checked' : ''} style="width:18px;height:18px;min-height:0;margin-top:2px"><span>Einpressmuttern/-bolzen und Nietmuttern mit ihrem Blechteil als ein Teil behandeln<br><span class="tiny">${(S.units || []).filter(g => g.kind === 'pem').length} Blechteil(e) erkannt (Name enthält z. B. „Einpress“, „PEM“, „S-M4“, „Nietmutter“).</span></span></label>
    ${(() => { const subs = subAssemblies(); const off = new Set(S.meta.subOff || []);
      if (!subs.length) return '<div class="tiny">Keine Unterbaugruppen in der CAD-Datei gefunden' + (S.parts.some(p => p.asm) ? '' : ' (Projekt vor Version 5.5.7 eingelesen – bitte neu analysieren)') + '.</div>';
      return `<label class="row" style="gap:8px;cursor:pointer"><input type="checkbox" id="cad-subj" ${S.meta.subJoin !== false ? 'checked' : ''} style="width:18px;height:18px;min-height:0"> Unterbaugruppen aus dem CAD als ein Teil behandeln</label>
        <div class="cad-sublist" ${S.meta.subJoin === false ? 'hidden' : ''}>${subs.map(g => `<label class="row tiny" style="gap:8px;cursor:pointer"><input type="checkbox" data-sub="${esc(g.key)}" ${off.has(g.key) ? '' : 'checked'} style="width:16px;height:16px;min-height:0"> ${esc(g.name)} <span class="muted">(${g.ids.length} Teile)</span></label>`).join('')}</div>`; })()}
    <div class="tiny">Zusammengefasste Teile erscheinen gemeinsam in einem Schritt und werden im 3D gemeinsam ausgewählt (Alt + Klick wählt ein Einzelteil). Jede Änderung hier berechnet die Reihenfolge neu (eigene Anpassungen an Schritten gehen dabei verloren – Rückgängig ist möglich).</div>
  </div>`;
  $('#cad-up', el).addEventListener('change', e => { S.meta.upAxis = e.target.value; setUp(); S.steps.forEach(s => s.cam = null); regenTexts(); afterChange(); });
  $('#cad-mt', el).addEventListener('input', e => { S.meta.title = e.target.value; });
  $('#cad-ma', el).addEventListener('input', e => { S.meta.art = e.target.value; });
  // Einschalten: vorhandene Schritte zusammenführen. Ausschalten: Reihenfolge neu berechnen (sonst blieben die Teile zusammen).
  const changed = async (joinMore) => {
    const stop = API.busy ? API.busy('Reihenfolge wird neu berechnet …') : () => {};
    try { await runSequence(); thumbs.clear(); renderWork(); histTrack(); toast('Reihenfolge neu berechnet'); } finally { stop(); }
  };
  $('#cad-pem', el).addEventListener('change', e => { S.meta.pemJoin = e.target.checked; changed(e.target.checked); });
  $('#cad-subj', el)?.addEventListener('change', e => { S.meta.subJoin = e.target.checked; changed(e.target.checked); });
  $$('input[data-sub]', el).forEach(c => c.addEventListener('change', e => {
    const off = new Set(S.meta.subOff || []); if (e.target.checked) off.delete(c.dataset.sub); else off.add(c.dataset.sub);
    S.meta.subOff = [...off]; changed(e.target.checked);
  }));
}
function bindList() {
  const list = $('#cad-list', ROOT); let dragFrom = null;
  list.addEventListener('dragstart', e => { const li = e.target.closest('.cad-step'); dragFrom = +li.dataset.i; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', String(dragFrom)); });
  list.addEventListener('dragover', e => { e.preventDefault(); e.stopPropagation(); $$('.cad-step.drag-over', list).forEach(x => x.classList.remove('drag-over')); e.target.closest('.cad-step')?.classList.add('drag-over'); });
  list.addEventListener('drop', e => { e.preventDefault(); e.stopPropagation(); $$('.cad-step.drag-over', list).forEach(x => x.classList.remove('drag-over')); const li = e.target.closest('.cad-step'); if (li && dragFrom !== null) { const from = S.steps[dragFrom]; if (from && stepSel.has(from.uid) && stepSel.size > 1) { if (!stepSel.has(li.dataset.uid)) moveStepsTo((+li.dataset.i > dragFrom ? 'after:' : 'before:') + li.dataset.uid); } else moveStep(dragFrom, +li.dataset.i); } dragFrom = null; });
}
function select(i) {
  if (pickMode && pickMode.mode === 'wire') pickMode = null;
  rowHover.clear(); hoverOff();
  S.sel = Math.max(0, Math.min(S.steps.length - 1, i));
  $$('.cad-step', ROOT).forEach(li => li.classList.toggle('sel', +li.dataset.i === S.sel));
  revealSel(); updateUnhide();
  if (insTab !== 'step') insTab = 'step';
  renderInsTabs(); renderIns(); updateHead(); showStep(S.sel); renderPickBox();
}
function renderInsTabs() { $$('.cad-ins .seg button', ROOT).forEach(b => b.classList.toggle('on', b.dataset.cad === 'ins:' + insTab)); }
function moveStep(from, to) {
  if (from === to || to < 0 || to >= S.steps.length) return;
  const keep = S.steps[S.sel].uid;
  const [s] = S.steps.splice(from, 1); S.steps.splice(to, 0, s);
  S.sel = S.steps.findIndex(x => x.uid === (from === S.sel ? s.uid : keep));
  afterChange();
}
// Schritt löschen: seine Teile fallen aus der Anleitung (bleiben im 3D nur als Folgeteil sichtbar). Rückgängig per Hinweis.
function deleteStep(i) {
  const st = S.steps[i]; if (!st) return;
  S.steps.splice(i, 1);
  if (!S.steps.length) { S.steps.splice(i, 0, st); return toast('Der letzte Schritt kann nicht gelöscht werden'); }
  thumbs.delete(st.uid);
  S.sel = Math.min(i, S.steps.length - 1);
  afterChange();
  const n = st.kind === 'wire' ? wiresOf(st).length + ' Ader(n)' : st.parts.length + ' Teil' + (st.parts.length === 1 ? '' : 'e');
  toast(`Schritt ${i + 1} gelöscht (${n})`, 'Rückgängig', () => {
    const inUse = new Set(S.steps.flatMap(s => s.parts));
    st.parts = st.parts.filter(id => !inUse.has(id));     // inzwischen anders verwendete Teile nicht doppeln
    S.steps.splice(Math.min(i, S.steps.length), 0, st); S.sel = S.steps.indexOf(st);
    afterChange();
  });
}
// Nach dem Verschieben: beim bisherigen Schritt bleiben; ist er leer geworden, den Schritt anzeigen,
// der vorher direkt danach kam (bzw. davor, wenn es der letzte war) – nicht zum Ziel springen.
function stayNear(ctx) {
  let i = S.steps.findIndex(x => x.uid === ctx.cur);
  if (i < 0) i = S.steps.findIndex(x => x.uid === ctx.next);
  if (i < 0) i = S.steps.findIndex(x => x.uid === ctx.prev);
  S.sel = Math.max(0, Math.min(S.steps.length - 1, i >= 0 ? i : ctx.idx));
}
const posCtx = () => ({ cur: S.steps[S.sel]?.uid, next: S.steps[S.sel + 1]?.uid, prev: S.steps[S.sel - 1]?.uid, idx: S.sel });
// Teil verschieben: 'new' / 'new:after' = neuer Schritt direkt danach, 'new:before' = davor, Zahl = zu diesem Schritt.
// Der bearbeitete Schritt bleibt ausgewählt, damit man weitere Teile verschieben kann.
function movePart(id, to) {
  const ctx = posCtx();
  const from = S.steps.find(s => s.parts.includes(id));
  if (!from) {                                  // Teil aus einem gelöschten Schritt wieder aufnehmen
    const t = typeof to === 'number' ? S.steps[to] : S.steps[S.sel]; if (!t || t.kind === 'wire') return;
    t.parts.push(id); afterChange(); return toast(`„${labelOf(S.parts[id])}“ wieder in Schritt ${S.steps.indexOf(t) + 1} aufgenommen`);
  }
  const cur = S.steps[S.sel];
  let msg;
  if (typeof to === 'string') {
    const at = to === 'new:end' ? S.steps.length : S.steps.indexOf(from) + (to === 'new:before' ? 0 : 1);
    from.parts = from.parts.filter(x => x !== id);
    S.steps.splice(at, 0, { uid: rid(), parts: [id], dir: from.dir, kind: RX_FAST.test(labelOf(S.parts[id])) ? 'fast' : 'part', title: '', text: '', note: '', tools: '', auto: true, cam: null, view: from.view });
    msg = `„${labelOf(S.parts[id])}“ ist jetzt eigener Schritt`;
  } else {
    const t = S.steps[to]; if (!t || t === from) return;
    from.parts = from.parts.filter(x => x !== id); t.parts.push(id);
    msg = `„${labelOf(S.parts[id])}“ zu Schritt ${to + 1} hinzugefügt`;
  }
  const target = S.steps.find(s => s.parts.includes(id));
  // Auswahl auf dem bisherigen Schritt halten (falls er leer wurde: auf dem Ziel)
  const target2 = S.steps.find(st => st.parts.includes(id));
  if (unitsTouching([id]).some(g => g.ids.includes(id) && S.steps.find(st => st.parts.includes(g.main)) !== target2)) detachFromUnits([id], false);
  afterChange();
  stayNear(ctx);
  const n = S.steps.indexOf(target) + 1;
  refreshSel();
  toast(msg.replace('eigener Schritt', 'eigener Schritt ' + n), 'Anzeigen', () => select(n - 1));
}
function afterChange() {
  S.steps = S.steps.filter(s => s.parts.length || (s.kind === 'wire' && wiresOf(s).length));
  S.sel = Math.max(0, Math.min(S.sel, S.steps.length - 1));
  regenTexts(); renderWork(); scheduleThumbs(); histTrack();
}

// ======================= Elektro (V5): Schaltplan → Verdrahtungsschritte =======================
const WIRE_COLORS = { vio: 0x7048e8, vi: 0x7048e8, br: 0x8b5a2b, bn: 0x8b5a2b, sw: 0x222222, bk: 0x222222, bl: 0x1c7ed6, bu: 0x1c7ed6, rt: 0xe03131, rd: 0xe03131,
  gn: 0x2f9e44, ge: 0xf2c200, ye: 0xf2c200, gnge: 0x8bc34a, gnye: 0x8bc34a, ws: 0xf1f3f5, wh: 0xf1f3f5, gr: 0x868e96, gy: 0x868e96, or: 0xfd7e14, og: 0xfd7e14 };
const SRC_COL = '#2f9e44', DST_COL = '#1971c2', CABLE_COL = 0xf2b705;
// Aderfarbe aus der Eingabe: Kürzel (DIN: rt, bl, sw … / IEC: RD, BU, BK …) oder Wort (rot, dunkelblau, grün-gelb …).
// Ergebnis: eine oder zwei Farben (zweifarbig = gestreift, z. B. grün-gelb).
const COLOR_WORDS = { rot: 0xe03131, blau: 0x1c7ed6, dunkelblau: 0x1c3f94, dbl: 0x1c3f94, hellblau: 0x74c0fc, hbl: 0x74c0fc, schwarz: 0x222222, braun: 0x8b5a2b,
  grün: 0x2f9e44, gruen: 0x2f9e44, gelb: 0xf2c200, weiß: 0xf1f3f5, weiss: 0xf1f3f5, grau: 0x868e96, orange: 0xfd7e14, violett: 0x7048e8, lila: 0x7048e8,
  vt: 0x7048e8, rosa: 0xf783ac, pink: 0xf783ac, rs: 0xf783ac, pk: 0xf783ac, türkis: 0x15aabf, tuerkis: 0x15aabf, tk: 0x15aabf, tq: 0x15aabf,
  red: 0xe03131, blue: 0x1c7ed6, black: 0x222222, brown: 0x8b5a2b, green: 0x2f9e44, yellow: 0xf2c200, white: 0xf1f3f5, grey: 0x868e96, gray: 0x868e96, violet: 0x7048e8 };
function wireColors(txt) {
  let t = String(txt || '').toLowerCase().replace(/\s+/g, ' ').trim(); if (!t) return null;
  const one = (w) => WIRE_COLORS[w] ?? COLOR_WORDS[w];
  if (one(t.replace(/[ /+-]/g, '')) !== undefined && !/^(gnge|gnye|grüngelb|gruengelb)$/.test(t.replace(/[ /+-]/g, ''))) return [one(t.replace(/[ /+-]/g, ''))];
  if (/^(gn ?[/+-]? ?(ge|ye)|grün ?[/+-]? ?gelb|gruen ?[/+-]? ?gelb|green ?[/+-]? ?yellow|pe)$/.test(t)) return [0x2f9e44, 0xf2c200];
  const parts = t.split(/[ /+-]+/).map(one).filter(v => v !== undefined);
  return parts.length ? parts.slice(0, 2) : null;
}
const stripeTex = new Map();
function wireMaterial(cols) {
  if (!cols) return new THREE.MeshStandardMaterial({ color: CABLE_COL, roughness: 0.45, emissive: CABLE_COL, emissiveIntensity: 0.15 });
  if (cols.length === 1) return new THREE.MeshStandardMaterial({ color: cols[0], roughness: 0.45, emissive: cols[0], emissiveIntensity: 0.12 });
  const key = cols.join('-');
  if (!stripeTex.has(key)) {           // Streifen wie bei grün-gelber Schutzleiter-Ader
    const cv = document.createElement('canvas'); cv.width = 64; cv.height = 64; const g = cv.getContext('2d');
    for (let i = 0; i < 4; i++) { g.fillStyle = '#' + cols[i % 2].toString(16).padStart(6, '0'); g.fillRect(0, i * 16, 64, 16); }
    const tx = new THREE.CanvasTexture(cv); tx.wrapS = tx.wrapT = THREE.RepeatWrapping; tx.repeat.set(3, 1); tx.colorSpace = THREE.SRGBColorSpace; stripeTex.set(key, tx);
  }
  return new THREE.MeshStandardMaterial({ map: stripeTex.get(key), roughness: 0.45 });
}
let pickMode = null;      // {bmk, mode:'part'|'marker'}
let wireGroup = null;

function elecInit() { if (!S.elec) S.elec = { file: null, res: null, conns: [], devices: [], terminals: [], map: {}, busy: false, err: '' }; return S.elec; }
const isDev = (b) => elecInit().devices.some(d => d.bmk === b);
const descOf = (b) => (elecInit().devices.find(d => d.bmk === b) || {}).desc || '';
// Klemmenblock: alle gleichartigen Teile, die sich (über Nachbarn) berühren – z. B. aneinandergereihte Reihenklemmen
function blockChain(ids) {
  const key = (id) => norm(S.parts[id]?.clean || S.parts[id]?.name || '');
  const keys = new Set(ids.map(key)), seen = new Set(ids), queue = ids.slice();
  while (queue.length) {
    const id = queue.shift();
    for (const nb of S.contacts.get(id) || []) if (!seen.has(nb) && keys.has(key(nb))) { seen.add(nb); queue.push(nb); }
  }
  return [...seen];
}
function devPartIds(b) { const m = elecInit().map[b]; return m && m.type === 'part' ? m.ids : []; }

async function loadSchematic(file) {
  const E = elecInit(); E.busy = true; E.err = ''; E.file = file; renderIns();
  try {
    const pdfjs = await import('../lib/pdf.js');
    pdfjs.GlobalWorkerOptions.workerSrc = new URL('../lib/pdf.worker.js', import.meta.url).href;
    const res = await parseSchematic(pdfjs, new Uint8Array(await file.arrayBuffer()));
    E.res = res;
    E.devices = res.devices; E.terminals = res.terminals;
    E.conns = res.conns.map(c => ({ id: rid(), a: c.a, b: c.b, color: c.color, cs: c.cs, page: c.page, use: false, userSet: false }));
    if (!res.textPages) E.err = 'Das PDF enthält keinen auslesbaren Text (vermutlich ein Scan). Verbindungen bitte von Hand anlegen.';
    else if (!E.conns.length) E.err = 'Es wurden keine Verbindungen erkannt. Verbindungen bitte von Hand anlegen.';
    autoMapElec(); updateUse();
  } catch (e) { console.error(e); E.err = 'Das PDF konnte nicht gelesen werden: ' + e.message; }
  finally { E.busy = false; renderIns(); }
}

// Geräte (Lüfter, Netzteil …) den 3D-Teilen zuordnen: Beschreibung ↔ Benennung, Gruppe ↔ Baugruppenname
function autoMapElec() {
  const E = elecInit(); const title = new Set(norm(S.meta.title).split(' ').filter(t => t.length > 3));
  const tok = (s) => new Set(norm(s).split(' ').filter(t => t.length > 2));
  const used = new Set(Object.values(E.map).filter(m => m.type === 'part').flatMap(m => m.ids));
  const cand = [];
  for (const d of E.devices) {
    if (E.map[d.bmk]) continue;
    const dt = tok(d.desc + ' ' + d.desc.replace(/-/g, ' '));
    const grpBonus = [...tok(d.group)].some(t => title.has(t) || [...title].some(x => x.includes(t) || t.includes(x))) ? 10 : 0;
    for (const p of S.parts) {
      const words = norm(labelOf(p)).split(' ').filter(Boolean);
      const pt = new Set(words.filter(t => t.length > 2)); let sc = 0;
      for (const t of dt) for (const u of pt) { if (t === u) sc += 2; else if (t.length > 4 && (u.includes(t) || t.includes(u))) sc += 0.5; }
      if (sc && dt.has(words[0])) sc += 1;             // Benennung beginnt mit dem Gerätenamen (z. B. "Luefter 24VDC …")
      if (sc) cand.push({ bmk: d.bmk, id: p.id, sc: sc + grpBonus });
    }
  }
  cand.sort((x, y) => y.sc - x.sc || (x.bmk < y.bmk ? -1 : 1) || x.id - y.id);
  const done = new Set();
  for (const c of cand) {
    if (done.has(c.bmk) || used.has(c.id)) continue;
    // nur zuordnen, wenn die Gruppe passt oder es keine Konkurrenz mit Gruppenbonus gibt
    if (c.sc < 10 && cand.some(o => o.id === c.id && o.sc >= 10)) continue;
    E.map[c.bmk] = { type: 'part', ids: [c.id] }; done.add(c.bmk); used.add(c.id);
  }
}
// Relevante Verbindungen: an zugeordneten Geräten, Brücken zwischen deren Klemmleisten, Zuleitungen an diese Klemmleisten
function updateUse() {
  const E = elecInit();
  const devs = new Set(E.devices.filter(d => devPartIds(d.bmk).length).map(d => d.bmk));
  const terms = new Set();
  for (const c of E.conns) for (const [x, y] of [[c.a, c.b], [c.b, c.a]]) if (x.kind === 'dev' && devs.has(x.bmk) && y.kind === 'term') terms.add(y.bmk);
  for (const b in E.map) if (E.map[b].type === 'marker' || (E.map[b].type === 'part' && !isDev(b))) terms.add(b);
  for (const c of E.conns) {
    if (c.userSet) continue;
    const ends = [c.a, c.b];
    c.use = ends.some(e => e.kind === 'dev' && devs.has(e.bmk)) ||
      (ends.every(e => e.kind === 'ext' || (e.kind === 'term' && terms.has(e.bmk))) && ends.some(e => e.kind === 'term'));
  }
}
function parseEnd(txt) {
  const E = elecInit(); txt = String(txt || '').trim();
  if (!txt) return null;
  if (/^(→|->)/.test(txt)) { const r = txt.replace(/^(→|->)\s*/, ''); const m = r.match(/^(\S+)\s*(.*)$/); return { kind: 'ext', ext: m ? m[1] : r, sig: m ? m[2] : '' }; }
  const m = txt.match(/^(.+?)[:](.+)$/); if (!m) return null;
  const known = [...E.devices.map(d => d.bmk), ...E.terminals];
  const full = known.find(b => b === m[1]) || known.find(b => shortBmk(b) === m[1].replace(/^.*-/, '')) || m[1];
  return { kind: isDev(full) ? 'dev' : 'term', bmk: full, pin: m[2].trim() };
}

// Schritte erzeugen
function buildWireSteps() {
  const E = elecInit();
  const used = E.conns.filter(c => c.use && c.a && c.b);
  if (!used.length) { toast('Keine Verbindungen ausgewählt.'); return; }
  S.steps = S.steps.filter(s => s.kind !== 'wire');
  const stepOfPart = new Map(); S.steps.forEach((s, i) => s.parts.forEach(p => stepOfPart.set(p, i)));
  const byDev = new Map(), bridges = new Map(), feeds = new Map(), rest = [];
  for (const c of used) {
    const dEnd = [c.a, c.b].find(e => e.kind === 'dev' && devPartIds(e.bmk).length) || [c.a, c.b].find(e => e.kind === 'dev');
    if (dEnd) { if (!byDev.has(dEnd.bmk)) byDev.set(dEnd.bmk, []); byDev.get(dEnd.bmk).push(c); continue; }
    if (c.a.kind === 'term' && c.b.kind === 'term') { const k = [c.a.bmk, c.b.bmk].sort().join('|'); if (!bridges.has(k)) bridges.set(k, []); bridges.get(k).push(c); continue; }
    const t = [c.a, c.b].find(e => e.kind === 'term');
    if (t) { if (!feeds.has(t.bmk)) feeds.set(t.bmk, []); feeds.get(t.bmk).push(c); continue; }
    rest.push(c);
  }
  const devOrder = [...byDev.keys()].sort((x, y) => {
    const sx = Math.min(...devPartIds(x).map(id => stepOfPart.get(id) ?? 1e9), 1e9), sy = Math.min(...devPartIds(y).map(id => stepOfPart.get(id) ?? 1e9), 1e9);
    return sx - sy || (x < y ? -1 : 1);
  });
  const mk = (sub, conns, key) => ({ uid: rid(), parts: [], dir: -1, kind: 'wire', sub, key, wires: conns.map(c => c.id), title: '', text: '', note: '', tools: '', auto: true, cam: null });
  const add = [];
  for (const b of devOrder) add.push(mk('dev', byDev.get(b), b));
  for (const [k, cs] of bridges) add.push(mk('bridge', cs, k));
  for (const [k, cs] of feeds) add.push(mk('feed', cs, k));
  if (rest.length) add.push(mk('other', rest, ''));
  S.steps.push(...add);
  S.sel = S.steps.length - add.length;
  insTab = 'step'; regenTexts(); renderWork(); scheduleThumbs();
  toast(add.length + ' Verdrahtungsschritt' + (add.length === 1 ? '' : 'e') + ' angelegt');
}
const wiresOf = (st) => (st.wires || []).map(id => elecInit().conns.find(c => c.id === id)).filter(Boolean);
const short = (e) => endLabel(e, true);
const adern = (c) => [c.color ? colorName(c.color) : '', c.cs].filter(Boolean).join(', ');
function genWireText(st) {
  // Kurzer Text – die genaue Belegung steht in der Tabelle „Verkabelung“ auf der Folie
  const ws = wiresOf(st); const lines = []; let title = '';
  const n = ws.length, aw = n === 1 ? '1 Ader' : n + ' Adern';
  const tSet = [...new Set(ws.flatMap(c => [c.a, c.b]).filter(e => e.kind === 'term').map(e => shortBmk(e.bmk)))];
  if (st.sub === 'dev') {
    const desc = descOf(st.key);
    title = (desc ? desc + ' ' : '') + shortBmk(st.key) + ' anschließen';
    lines.push(`${shortBmk(st.key)}: ${aw} an ${tSet.join(', ') || 'Klemme'} anschließen`, 'Belegung siehe Tabelle Verkabelung', 'Sitz der Adern prüfen (Zugprobe)');
  } else if (st.sub === 'bridge') {
    const [x, y] = st.key.split('|').map(shortBmk);
    title = 'Brücken ' + x + ' → ' + y + ' setzen';
    lines.push(`${n} Brücke${n === 1 ? '' : 'n'} von ${x} nach ${y} setzen`, 'Aderfarbe und Querschnitt siehe Tabelle');
  } else if (st.sub === 'feed') {
    title = 'Zuleitung an ' + shortBmk(st.key) + ' anschließen';
    lines.push(`${aw} der Zuleitung an ${shortBmk(st.key)} anschließen`, 'Belegung siehe Tabelle Verkabelung');
  } else { title = 'Weitere Verbindungen'; lines.push(aw + ' laut Tabelle anschließen'); }
  const pages = [...new Set(ws.map(c => c.page).filter(Boolean))];
  return { title, text: lines.join('\n'), tools: '', note: pages.length ? 'Laut Schaltplan Seite ' + pages.join(', ') : '' };
}
// Anker im 3D für ein Kennzeichen
function anchorOf(bmk, towards) {
  const m = elecInit().map[bmk];
  if (m && m.type === 'marker') return new THREE.Vector3().fromArray(m.p);
  if (m && m.type === 'part' && m.ids.length) {
    const b = partsBox(m.ids);
    // Anschluss auf der Oberseite des Teils (Richtung „oben“), möglichst zur Gegenseite hin
    const p = towards ? b.clampPoint(towards, new THREE.Vector3()) : b.getCenter(new THREE.Vector3());
    if (S.meta.upAxis === 'y') p.y = b.max.y; else p.z = b.max.z;
    return p;
  }
  return null;
}
function labelSprite(text, color) {
  const cv = document.createElement('canvas'); const ctx = cv.getContext('2d');
  const fs = 44; ctx.font = `700 ${fs}px system-ui, sans-serif`;
  const w = Math.ceil(ctx.measureText(text).width) + 36; cv.width = w; cv.height = fs + 28;
  ctx.font = `700 ${fs}px system-ui, sans-serif`;
  ctx.fillStyle = color; ctx.beginPath(); ctx.roundRect ? ctx.roundRect(0, 0, w, cv.height, 14) : ctx.rect(0, 0, w, cv.height); ctx.fill();
  ctx.fillStyle = '#fff'; ctx.textBaseline = 'middle'; ctx.fillText(text, 18, cv.height / 2 + 2);
  const tex = new THREE.CanvasTexture(cv); tex.colorSpace = THREE.SRGBColorSpace;
  const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: false, transparent: true, sizeAttenuation: false }));
  const h = 0.034; sp.scale.set(h * w / cv.height, h, 1); sp.renderOrder = 10;   // feste Größe auf dem Bild
  return sp;
}
function clearWires() {
  if (!wireGroup) return;
  wireGroup.traverse(o => { o.geometry?.dispose(); if (o.material) { o.material.map?.dispose(); o.material.dispose(); } });
  wireGroup.clear();
}
// Szene für einen Verdrahtungsschritt; liefert die Box der beteiligten Punkte


// ======================= Lupen im Folienbild (Verdrahtung) =======================
// Je Aderende (nahe beieinander liegende Enden gemeinsam) eine runde Vergrößerung aus derselben Blickrichtung,
// dazu ein Kreis um die Stelle im Gesamtbild und eine Verbindungslinie.
function drawLoupes(ctx, w, h, st, cam, bg) {
  if (st.kind !== 'wire' || st.loupes === false || !wireEnds.length || w < 380) return;
  const Z = st.loupeZoom || 4, L = Math.round(Math.min(w, h) * (st.loupeSize || 0.3)), R = L / 2, rSrc = R / Z;
  // Enden im Bild
  const pts = wireEnds.map(e => { const v = e.p.clone().project(cam); return Object.assign({}, e, { x: (v.x + 1) / 2 * w, y: (1 - v.y) / 2 * h, inView: Math.abs(v.x) <= 1 && Math.abs(v.y) <= 1 && v.z < 1 }); }).filter(e => e.inView);
  if (!pts.length) return;
  // Enden bündeln, die in eine Lupe passen
  const clusters = [];
  for (const e of pts) {
    const c = clusters.find(c => Math.hypot(c.x - e.x, c.y - e.y) < rSrc * 0.75);
    if (c) { c.items.push(e); c.x = c.items.reduce((s, i) => s + i.x, 0) / c.items.length; c.y = c.items.reduce((s, i) => s + i.y, 0) / c.items.length; }
    else clusters.push({ x: e.x, y: e.y, items: [e] });
  }
  clusters.sort((a, b) => b.items.length - a.items.length);
  const use = clusters.slice(0, 4);
  // Wie viel „Modell“ liegt an einer Stelle? (Bildpunkte, die nicht Hintergrund sind)
  const bgc = new THREE.Color(bg); const br = bgc.r * 255, bgG = bgc.g * 255, bb = bgc.b * 255;
  const img = ctx.getImageData(0, 0, w, h).data;
  const busy = (cx, cy) => { let n = 0, t = 0; for (let i = -6; i <= 6; i++) for (let j = -6; j <= 6; j++) { if (i * i + j * j > 36) continue; const x = Math.round(cx + i * R / 6), y = Math.round(cy + j * R / 6); if (x < 0 || y < 0 || x >= w || y >= h) continue; t++; const k = (y * w + x) * 4; if (Math.abs(img[k] - br) + Math.abs(img[k + 1] - bgG) + Math.abs(img[k + 2] - bb) > 24) n++; } return t ? n / t : 1; };
  const m = R + Math.round(Math.min(w, h) * 0.025);
  const cands = [[m, m], [w - m, m], [m, h - m], [w - m, h - m], [m, h / 2], [w - m, h / 2], [w / 2, m], [w / 2, h - m]];
  // Beschriftungsschilder im Bild (ungefähr: Rechteck über dem Aderende) – Lupen sollen sie nicht verdecken
  const P = cam.projectionMatrix.elements;
  const tags = wireLabels.map(Lb => { const v = Lb.anchor.clone().project(cam); const tw = Lb.sp.scale.x * P[0] / 2 * w, th = Lb.sp.scale.y * P[5] / 2 * h;
    const cx = (v.x + 1) / 2 * w + (0.5 - Lb.sp.center.x) * tw, cy = (1 - v.y) / 2 * h - (0.5 - Lb.sp.center.y) * th; return { x0: cx - tw / 2, x1: cx + tw / 2, y0: cy - th / 2, y1: cy + th / 2 }; });
  const hitsTag = (x, y, r) => tags.some(t => { const nx = Math.max(t.x0, Math.min(x, t.x1)), ny = Math.max(t.y0, Math.min(y, t.y1)); return Math.hypot(nx - x, ny - y) < r; });
  const placed = [];
  for (const c of use) {
    let best = null, bs = Infinity;
    for (const [x, y] of cands) {
      if (placed.some(p => Math.hypot(p.x - x, p.y - y) < L * 1.04)) continue;
      if (hitsTag(x, y, R * 1.08)) continue;
      if (use.some(o => Math.hypot(o.x - x, o.y - y) < R + rSrc)) continue;          // keine Stelle verdecken, die gezeigt werden soll
      const sc = busy(x, y) * 3 + Math.hypot(c.x - x, c.y - y) / Math.max(w, h);
      if (sc < bs) { bs = sc; best = { x, y }; }
    }
    if (!best) continue;
    placed.push(Object.assign(best, { c }));
  }
  if (!placed.length) return;
  // Nahaufnahmen rendern (Beschriftungsschilder ausblenden – die Lupe bekommt eine eigene Unterschrift)
  const hidden = []; wireLabels.forEach(Lb => { hidden.push([Lb.sp, Lb.sp.visible], [Lb.line, Lb.line.visible]); Lb.sp.visible = false; Lb.line.visible = false; });
  const fwd = new THREE.Vector3(); cam.getWorldDirection(fwd);
  renderer.setSize(L, L, false);
  const shots = placed.map(pl => {
    const tgt = new THREE.Vector3(pl.c.x / w * 2 - 1, -(pl.c.y / h * 2 - 1), 0.5).unproject(cam);
    // Punkt auf Höhe der Aderenden (Tiefe des nächsten Endes)
    const depth = Math.min(...pl.c.items.map(i => i.p.clone().sub(cam.position).dot(fwd)));
    const ray = tgt.clone().sub(cam.position).normalize(); const t = depth / Math.max(1e-6, ray.dot(fwd)); const focus = cam.position.clone().add(ray.multiplyScalar(t));
    const c2 = cam.clone(); c2.aspect = 1;   // gleicher Standpunkt, engerer Bildwinkel → Z-fach vergrößert
    c2.fov = THREE.MathUtils.radToDeg(2 * Math.atan(Math.tan(THREE.MathUtils.degToRad(cam.fov) / 2) * (L / h) / Z));
    c2.position.copy(cam.position); c2.up.copy(cam.up); c2.lookAt(focus); c2.near = Math.max(cam.near, depth * 0.05); c2.far = cam.far; c2.updateProjectionMatrix();
    renderer.render(scene, c2);
    const cv = document.createElement('canvas'); cv.width = L; cv.height = L; cv.getContext('2d').drawImage(renderer.domElement, 0, 0, L, L);
    return cv;
  });
  hidden.forEach(([o, v]) => { o.visible = v; });
  // zeichnen: Linie, Kreis um die Stelle, Lupe, Unterschrift
  const ring = Math.max(2, Math.round(L / 90)), font = Math.round(L * 0.075);
  placed.forEach((pl, i) => {
    const { c } = pl, col = c.items.some(x => x.dev) && !c.items.some(x => !x.dev) ? SRC_COL : DST_COL;
    const dx = pl.x - c.x, dy = pl.y - c.y, d = Math.hypot(dx, dy) || 1;
    ctx.save();
    ctx.strokeStyle = col; ctx.lineWidth = ring; ctx.globalAlpha = 0.9;
    ctx.beginPath(); ctx.moveTo(c.x + dx / d * rSrc, c.y + dy / d * rSrc); ctx.lineTo(pl.x - dx / d * R, pl.y - dy / d * R); ctx.stroke();
    ctx.beginPath(); ctx.arc(c.x, c.y, rSrc, 0, Math.PI * 2); ctx.stroke();
    ctx.globalAlpha = 1;
    ctx.shadowColor = 'rgba(0,0,0,.25)'; ctx.shadowBlur = ring * 4;
    ctx.beginPath(); ctx.arc(pl.x, pl.y, R, 0, Math.PI * 2); ctx.fillStyle = bg; ctx.fill(); ctx.shadowBlur = 0;
    ctx.save(); ctx.beginPath(); ctx.arc(pl.x, pl.y, R - ring / 2, 0, Math.PI * 2); ctx.clip(); ctx.drawImage(shots[i], pl.x - R, pl.y - R, L, L); ctx.restore();
    ctx.lineWidth = ring * 1.6; ctx.beginPath(); ctx.arc(pl.x, pl.y, R, 0, Math.PI * 2); ctx.stroke();
    // Unterschrift
    const txt = [...new Set(c.items.map(x => x.text))].join(' · ');
    ctx.font = `600 ${font}px Calibri, Carlito, Arial, sans-serif`; const tw = Math.min(L * 1.1, ctx.measureText(txt).width) + font;
    const ty = pl.y + R - font * 0.6; ctx.fillStyle = col; ctx.beginPath();
    const rx = pl.x - tw / 2, rh = font * 1.45; ctx.roundRect ? ctx.roundRect(rx, ty - rh / 2, tw, rh, rh / 2) : ctx.rect(rx, ty - rh / 2, tw, rh); ctx.fill();
    ctx.fillStyle = '#fff'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(txt, pl.x, ty, L * 1.1);
    ctx.restore();
  });
}

// ---------- Beschriftungen der Verdrahtung ohne Überlappung anordnen (im Bildraum, je Kamera) ----------
const wireLabels = [], wireGrips = [], wireStubs = [], wireEnds = [];
function layoutWireLabels(cam) {
  if (!wireLabels.length) return;
  cam.updateMatrixWorld(); cam.updateProjectionMatrix();
  const P = cam.projectionMatrix.elements, placed = [];
  const items = wireLabels.map(L => ({ L, a: L.anchor.clone().project(cam) })).sort((x, y) => y.a.y - x.a.y || x.a.x - y.a.x);
  // Aderenden selbst nicht verdecken
  items.forEach(it => placed.push({ x0: it.a.x - 0.012, x1: it.a.x + 0.012, y0: it.a.y - 0.012, y1: it.a.y + 0.012 }));
  for (const pts of wireStubs) {               // Aderstücke selbst freihalten
    const q = pts.map(v => v.clone().project(cam));
    placed.push({ x0: Math.min(...q.map(v => v.x)) - 0.01, x1: Math.max(...q.map(v => v.x)) + 0.01, y0: Math.min(...q.map(v => v.y)) - 0.01, y1: Math.max(...q.map(v => v.y)) + 0.01 });
  }
  const hit = (r) => placed.some(q => r.x0 < q.x1 && r.x1 > q.x0 && r.y0 < q.y1 && r.y1 > q.y0);
  for (const { L, a } of items) {
    const w = L.sp.scale.x * P[0], h = L.sp.scale.y * P[5], g = h * 0.35;
    const cands = [];
    for (let ring = 0; ring < 6; ring++) {
      const up = g + ring * h * 1.12;
      for (const fx of [0, 0.62, -0.62, 1.24, -1.24]) cands.push([fx * w, up]);
      if (ring < 3) for (const fx of [0, 0.62, -0.62]) cands.push([fx * w, -g - h - ring * h * 1.12]);   // darunter
    }
    let best = cands[0];
    for (const c of cands) { const r = { x0: a.x + c[0] - w / 2 - 0.004, x1: a.x + c[0] + w / 2 + 0.004, y0: a.y + c[1] - 0.004, y1: a.y + c[1] + h + 0.004 }; if (!hit(r)) { best = c; break; } }
    placed.push({ x0: a.x + best[0] - w / 2, x1: a.x + best[0] + w / 2, y0: a.y + best[1], y1: a.y + best[1] + h });
    L.sp.center.set(0.5 - best[0] / w, -best[1] / h);
    // Hinweislinie, wenn das Schild weggerückt ist
    const moved = Math.abs(best[0]) > 1e-6 || Math.abs(best[1] - g) > 1e-6;
    L.line.visible = moved;
    if (moved) {
      const ly = best[1] >= 0 ? a.y + best[1] : a.y + best[1] + h;
      const end = new THREE.Vector3(a.x + best[0], ly, a.z).unproject(cam);
      const pos = L.line.geometry.getAttribute('position'); pos.setXYZ(0, L.anchor.x, L.anchor.y, L.anchor.z); pos.setXYZ(1, end.x, end.y, end.z); pos.needsUpdate = true;
      L.line.geometry.computeBoundingSphere();
    }
  }
}
const wireStepShown = () => S.steps[S.sel]?.kind === 'wire';

// ---------- Aderenden genau platzieren: Vorschaupunkt beim Setzen, Enden mit der Maus ziehen ----------
let hoverDot = null, wireDrag = null, dragMoved = false;
// Ziel-Flächen für ein Aderende: nur das zugeordnete Bauteil (Gerät/Klemme); ohne Zuordnung alle sichtbaren, nicht ausgeblendeten Teile
function endTargets(connId, side) {
  const E = elecInit(), c = E.conns.find(x => x.id === connId), e = c && c[side];
  const m = e && e.bmk ? E.map[e.bmk] : null;
  if (m && m.type === 'part' && m.ids.length) return m.ids.map(id => meshes[id]).filter(Boolean);
  return meshes.filter(x => x.visible && x.material !== mats.ghost && x.material !== mats.faint);
}
function surfaceHit(e, cam, list) {
  const r = renderer.domElement.getBoundingClientRect();
  const v = new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
  const rc = new THREE.Raycaster(); rc.setFromCamera(v, cam || camera);
  return { rc, hit: rc.intersectObjects(list || meshes.filter(m => m.visible && m.material !== mats.ghost && m.material !== mats.faint), false)[0] };
}
function showHoverDot(p) {
  if (!hoverDot) {
    hoverDot = new THREE.Mesh(new THREE.SphereGeometry(1, 16, 12), new THREE.MeshBasicMaterial({ color: 0x952456, depthTest: false, transparent: true, opacity: 0.9 }));
    hoverDot.renderOrder = 12; scene.add(hoverDot);
  }
  const diag = modelBox.getSize(new THREE.Vector3()).length();
  hoverDot.scale.setScalar(diag * 0.004); hoverDot.visible = !!p; if (p) hoverDot.position.copy(p); needRender = true;
}
function hitToPos(hit, rc) {
  const n = hit.face ? hit.face.normal.clone().transformDirection(hit.object.matrixWorld) : null;
  if (n && n.dot(rc.ray.direction) > 0) n.negate();
  return { p: hit.point.toArray(), n: n ? n.toArray() : null };
}
function wirePointerDown(e) {
  if (!wireStepShown() || !wireGrips.length || e.button !== 0) return;
  const r = renderer.domElement.getBoundingClientRect();
  const v = new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
  const rc = new THREE.Raycaster(); rc.setFromCamera(v, camera);
  const g = rc.intersectObjects(wireGrips, false)[0]; if (!g) return;
  wireDrag = g.object.userData; dragMoved = false; controls.enabled = false;
  renderer.domElement.setPointerCapture?.(e.pointerId); renderer.domElement.style.cursor = 'grabbing';
}
let dragRaf = 0;
function wirePointerMove(e) {
  if (wireDrag) {
    const { rc, hit } = surfaceHit(e, camera, endTargets(wireDrag.conn, wireDrag.side)); if (!hit) return;
    const c = elecInit().conns.find(x => x.id === wireDrag.conn); if (!c) return;
    c.pos = c.pos || {}; c.pos[wireDrag.side] = hitToPos(hit, rc); dragMoved = true;
    showHoverDot(hit.point);
    if (!dragRaf) dragRaf = requestAnimationFrame(() => { dragRaf = 0; applyStep(S.sel); needRender = true; });
    return;
  }
  if (pickMode && pickMode.mode === 'wire') { const { hit } = surfaceHit(e, camera, endTargets(pickMode.conn, pickMode.side)); showHoverDot(hit ? hit.point : null); renderer.domElement.style.cursor = hit ? 'crosshair' : ''; return; }
  if (wireStepShown() && wireGrips.length) {
    const r = renderer.domElement.getBoundingClientRect();
    const v = new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    const rc = new THREE.Raycaster(); rc.setFromCamera(v, camera);
    renderer.domElement.style.cursor = rc.intersectObjects(wireGrips, false).length ? 'grab' : '';
  }
  if (hoverDot?.visible) showHoverDot(null);
}
function wirePointerUp() {
  if (!wireDrag) return;
  const moved = dragMoved; wireDrag = null; controls.enabled = true; renderer.domElement.style.cursor = '';
  showHoverDot(null);
  if (moved) { suppressPick = true; thumbs.delete(S.steps[S.sel]?.uid); renderIns(); applyStep(S.sel); scheduleThumbs(); histTrack(); scheduleSave(); toast('Aderende verschoben'); }
}
let suppressPick = false;

function applyWireStep(st) {
  if (!wireGroup) { wireGroup = new THREE.Group(); scene.add(wireGroup); }
  clearWires(); wireLabels.length = 0; wireGrips.length = 0; wireStubs.length = 0; wireEnds.length = 0;
  const E = elecInit(); const ws = wiresOf(st);
  const diag = modelBox.getSize(new THREE.Vector3()).length(); const center = modelBox.getCenter(new THREE.Vector3());
  const up = S.meta.upAxis === 'y' ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(0, 0, 1);
  const srcIds = new Set(), dstIds = new Set(); const box = new THREE.Box3();
  const endsBmk = new Set(ws.flatMap(c => [c.a, c.b]).filter(e => e.kind !== 'ext').map(e => e.bmk));
  for (const b of endsBmk) { const m = E.map[b]; if (m && m.type === 'part') m.ids.forEach(id => (isDev(b) ? srcIds : dstIds).add(id)); }   // ganzer Block farbig
  meshes.forEach((m, id) => {
    m.position.set(0, 0, 0); ghostMeshes[id].visible = false; m.visible = true;
    m.material = srcIds.has(id) ? mats.src : dstIds.has(id) ? mats.dst : (!offscreen && S.meta.wireFocus !== false ? mats.faint : mats.dim);
  });
  srcIds.forEach(id => box.union(S.parts[id].box)); dstIds.forEach(id => box.union(S.parts[id].box));
  // Ersatzpositionen für nicht platzierte Klemmen: neben dem Gerät
  const fallback = new Map();
  const anchor = (e, other) => {
    if (e.kind === 'ext') return null;
    const a = anchorOf(e.bmk, other); if (a) return a;
    if (!fallback.has(e.bmk)) {
      let base = other;
      if (!base) {   // nicht platzierte Klemme: neben dem verbundenen Gerät anordnen
        const dev = E.conns.filter(c => c.use).flatMap(c => [[c.a, c.b], [c.b, c.a]]).find(([x, y]) => x.kind === 'term' && x.bmk === e.bmk && y.kind === 'dev' && devPartIds(y.bmk).length);
        base = dev ? partsBox(devPartIds(dev[1].bmk)).getCenter(new THREE.Vector3()) : center.clone();
      }
      const out = base.clone().sub(center); out.sub(up.clone().multiplyScalar(out.dot(up))); if (out.lengthSq() < 1) out.set(1, 0, 0); out.normalize();
      fallback.set(e.bmk, base.clone().add(out.multiplyScalar(diag * 0.2)).add(up.clone().multiplyScalar(diag * 0.05 * (fallback.size + 1))));
    }
    return fallback.get(e.bmk);
  };
  const labels = new Map();
  const stubCount = new Map();
  ws.forEach((c, i) => {
    let A0 = anchor(c.a, null), B0 = anchor(c.b, null);
    let a = c.a.kind === 'ext' ? null : anchor(c.a, B0 || A0), b = c.b.kind === 'ext' ? null : anchor(c.b, A0 || B0);
    const fix = c.pos || {};
    const vA = fix.a && c.a.kind !== 'ext' ? new THREE.Vector3().fromArray(fix.a.p) : a, vB = fix.b && c.b.kind !== 'ext' ? new THREE.Vector3().fromArray(fix.b.p) : b;
    a = vA; b = vB;
    let pa = a, pb = b;
    if (!pa && pb) { const out = pb.clone().sub(center).normalize(); pa = pb.clone().add(out.multiplyScalar(diag * 0.22)); }
    if (!pb && pa) { const out = pa.clone().sub(center).normalize(); pb = pa.clone().add(out.multiplyScalar(diag * 0.22)); }
    if (!pa || !pb) return;
    // Nur Anschluss und ein kurzes Aderstück zeigen – der Kabelverlauf ist im Modell noch nicht bekannt
    const mat = wireMaterial(wireColors(c.color));
    const stubLen = diag * 0.07;
    const tips = [];
    for (const [p, q, real, fx, sideKey] of [[pa, pb, !!a, fix.a, 'a'], [pb, pa, !!b, fix.b, 'b']]) {
      if (!real) { tips.push(null); continue; }
      const key = p.toArray().map(v => v.toFixed(1)).join(',');
      const n = fx ? 0 : (stubCount.get(key) || 0); if (!fx) stubCount.set(key, n + 1);
      const toward = q.clone().sub(p); toward.sub(up.clone().multiplyScalar(toward.dot(up))); if (toward.lengthSq() < 1e-6) toward.set(1, 0, 0); toward.normalize();
      const side = new THREE.Vector3().crossVectors(up, toward).normalize();
      const start = p.clone().add(side.clone().multiplyScalar((n % 2 ? -1 : 1) * Math.ceil(n / 2) * diag * 0.011));
      // Gesetztes Ende: Ader kommt senkrecht aus der angetippten Fläche; sonst schräg nach oben
      const out = fx && fx.n ? new THREE.Vector3().fromArray(fx.n).normalize() : up;
      const dir = toward.multiplyScalar(fx && fx.n ? 0.35 : 0.55).add(out.clone().multiplyScalar(0.85)).normalize();
      const tip = start.clone().add(dir.clone().multiplyScalar(stubLen));
      const bend = start.clone().add(out.clone().multiplyScalar(stubLen * 0.55));
      const curve = new THREE.QuadraticBezierCurve3(start, bend, tip);
      wireGroup.add(new THREE.Mesh(new THREE.TubeGeometry(curve, 16, diag * 0.0009, 8, false), mat));
      const cap = new THREE.Mesh(new THREE.SphereGeometry(diag * 0.0014, 10, 6), mat); cap.position.copy(start); wireGroup.add(cap);   // Anschlusspunkt
      // unsichtbare, größere Greiffläche: Aderende mit der Maus verschieben
      const grip = new THREE.Mesh(new THREE.SphereGeometry(diag * 0.02, 8, 6), new THREE.MeshBasicMaterial({ visible: false }));
      grip.position.copy(start); grip.userData = { conn: c.id, side: sideKey }; wireGroup.add(grip); wireGrips.push(grip);
      box.expandByPoint(start); box.expandByPoint(tip); tips.push(tip); wireStubs.push([start.clone(), bend.clone(), tip.clone()]);
      { const eo = sideKey === 'a' ? c.a : c.b; wireEnds.push({ p: start.clone(), text: short(eo), dev: isDev(eo.bmk), col: adern(c) }); }
    }
    if (!a && tips[1]) pa = tips[1].clone().add(up.clone().multiplyScalar(diag * 0.02));   // Ziel außerhalb: Hinweis am Aderende
    if (!b && tips[0]) pb = tips[0].clone().add(up.clone().multiplyScalar(diag * 0.02));
    for (const [e, p] of [[c.a, a ? tips[0] : pa], [c.b, b ? tips[1] : pb]]) {
      const k = e.kind === 'ext' ? 'ext|' + e.ext + '|' + e.sig : e.bmk;
      if (!labels.has(k)) labels.set(k, { e, p, pins: new Set() });
      if (e.pin) labels.get(k).pins.add(e.pin);
    }
  });
  for (const [k, L] of labels) {
    const e = L.e;
    let text, col;
    if (e.kind === 'ext') { text = '→ ' + (e.sig || e.ext); col = '#495057'; }
    else { text = shortBmk(e.bmk) + (L.pins.size && !isDev(e.bmk) ? ' ' + [...L.pins].join(' / ') : ''); col = isDev(e.bmk) ? SRC_COL : DST_COL; }
    const sp = labelSprite(text, col);
    sp.position.copy(L.p); sp.center.set(0.5, -0.35);   // Schild über dem Aderende, Ader bleibt sichtbar
    wireGroup.add(sp);
    const lg = new THREE.BufferGeometry().setFromPoints([L.p.clone(), L.p.clone()]);
    const line = new THREE.Line(lg, new THREE.LineBasicMaterial({ color: col, depthTest: false, transparent: true, opacity: 0.85 }));
    line.renderOrder = 9; line.visible = false; wireGroup.add(line);
    wireLabels.push({ sp, anchor: L.p.clone(), line });
    // nicht platzierte Klemmleiste als Würfel andeuten
    if (e.kind === 'term' && !(E.map[e.bmk] && E.map[e.bmk].type === 'part')) {
      const cube = new THREE.Mesh(new THREE.BoxGeometry(diag * 0.022, diag * 0.022, diag * 0.022), mats.dst); cube.position.copy(L.p); wireGroup.add(cube);
    }
  }
  return box;
}

let elMoreOpen = false;                               // „Weitere Kennzeichen“ bleibt offen, solange man darin arbeitet
const natCmp = (a, b) => String(a).localeCompare(String(b), 'de', { numeric: true, sensitivity: 'base' });
function renderElec(el) {
  const E = elecInit();
  if (E.busy) { el.innerHTML = '<div class="card"><span class="spin" style="display:inline-block;vertical-align:middle"></span> Schaltplan wird ausgewertet…</div>'; return; }
  if (!E.res) {
    el.innerHTML = `<div class="card stack">
      <label class="cad-drop" id="el-drop" style="min-height:120px"><input type="file" id="el-file" accept=".pdf,application/pdf">
        <span class="ic">⚡</span><b>Schaltplan (PDF)</b><span class="small muted">Aus dem E-CAD exportiertes PDF mit markierbarem Text. Kennzeichen, Klemmstellen und Leitungen werden ausgelesen.</span></label>
      ${E.err ? `<div class="banner">${esc(E.err)}</div>` : ''}
      <p class="tiny" style="margin:0">Das PDF wird nur in diesem Browser gelesen und nicht hochgeladen.</p>
      <button class="btn sm" data-cad="el-manual">Ohne PDF: Verbindungen von Hand anlegen</button>
    </div>`;
    const inp = $('#el-file', el), z = $('#el-drop', el);
    inp.addEventListener('change', () => inp.files[0] && loadSchematic(inp.files[0]));
    z.addEventListener('dragover', e => { e.preventDefault(); e.stopPropagation(); z.classList.add('over'); });
    z.addEventListener('dragleave', () => z.classList.remove('over'));
    z.addEventListener('drop', e => { e.preventDefault(); e.stopPropagation(); z.classList.remove('over'); const f = e.dataTransfer.files[0]; if (f) loadSchematic(f); });
    return;
  }
  const optList = S.parts.map(p => {                  // alphabetisch (Zahlen natürlich: Teil 2 vor Teil 10)
    const si = S.steps.findIndex(s => s.parts.includes(p.id));
    return { id: p.id, t: labelOf(p) + (si >= 0 ? ' (Schritt ' + (si + 1) + ')' : '') };
  }).sort((a, b) => natCmp(a.t, b.t));
  const partOpts = (cur) => '<option value="">— nicht in dieser Baugruppe —</option>' + optList.map(o =>
    `<option value="${o.id}" ${cur && cur.type === 'part' && cur.ids[0] === o.id ? 'selected' : ''}>${esc(o.t)}</option>`).join('') + (cur && cur.type === 'marker' ? '<option value="marker" selected>📍 Position gesetzt</option>' : '');
  const bmkRow = (b, kind) => {
    const m = E.map[b]; const d = E.devices.find(x => x.bmk === b);
    const st = m ? '<span class="chip" style="background:var(--ok-soft);color:var(--ok)">✓</span>' : '<span class="chip">–</span>';
    return `<tr><td><b>${esc(shortBmk(b))}</b><div class="tiny">${esc(kind === 'dev' ? (d.desc || 'Gerät') + (d.group ? ' · ' + d.group : '') : 'Klemmleiste')}</div></td>
      <td><select data-elmap="${esc(b)}" aria-label="3D-Teil für ${esc(b)}">${partOpts(m)}</select>
      ${m && m.type === 'part' && m.ids.length > 1 ? `<div class="el-block"><span class="tiny"><b>Block aus ${m.ids.length} Teilen:</b></span>${m.ids.map(id => `<span class="chip">${esc(labelOf(S.parts[id]) || 'Teil')}<button data-cad="el-rmpart" data-bmk="${esc(b)}" data-id="${id}" aria-label="Aus dem Block entfernen">×</button></span>`).join('')}</div>` : ''}
      ${(() => { const ch = m && m.type === 'part' && m.ids.length ? blockChain(m.ids) : []; return ch.length > m?.ids?.length ? `<button class="btn sm" data-cad="el-chain" data-bmk="${esc(b)}" style="min-height:30px;margin-top:4px">⛓ ganzer Block: ${ch.length} gleiche Teile nebeneinander</button>` : ''; })()}
      <div class="row" style="gap:4px;margin-top:4px;flex-wrap:wrap"><button class="btn sm ghost" data-cad="el-pick" data-bmk="${esc(b)}" style="min-height:28px;padding:0 6px">im 3D wählen</button>${m && m.type === 'part' ? `<button class="btn sm ghost" data-cad="el-pickadd" data-bmk="${esc(b)}" style="min-height:28px;padding:0 6px">＋ weitere im 3D</button>` : ''}${kind === 'term' ? `<button class="btn sm ghost" data-cad="el-mark" data-bmk="${esc(b)}" style="min-height:28px;padding:0 6px">📍 Position setzen</button>` : ''}</div></td><td>${st}</td></tr>`;
  };
  const used = E.conns.filter(c => c.use).length;
  const relevantDevs = E.devices.filter(d => E.map[d.bmk] || E.conns.some(c => c.use && [c.a, c.b].some(e => e.bmk === d.bmk))).sort((a, b) => natCmp(shortBmk(a.bmk), shortBmk(b.bmk)));
  const otherDevs = E.devices.filter(d => !relevantDevs.includes(d)).sort((a, b) => natCmp(shortBmk(a.bmk), shortBmk(b.bmk)));
  const termsUsed = E.terminals.filter(t => E.conns.some(c => c.use && [c.a, c.b].some(e => e.bmk === t)) || E.map[t]).sort((a, b) => natCmp(shortBmk(a), shortBmk(b)));
  const termsOther = E.terminals.filter(t => !termsUsed.includes(t)).sort((a, b) => natCmp(shortBmk(a), shortBmk(b)));
  // Scrollposition merken – nach einer Auswahl soll die Liste nicht nach oben springen
  let scroller = el; while (scroller && scroller !== document.body && scroller.scrollHeight <= scroller.clientHeight) scroller = scroller.parentElement;
  const keepTop = scroller ? scroller.scrollTop : 0;
  const sortedConns = E.conns.slice().sort((x, y) => (y.use - x.use));
  el.innerHTML = `
  <div class="card stack">
    <div class="row" style="justify-content:space-between;flex-wrap:wrap;gap:6px"><div><b>${esc(E.file ? E.file.name : 'Manuelle Eingabe')}</b><div class="tiny">${E.res.pages || 0} Seiten · ${E.conns.length} Verbindungen · ${E.devices.length} Geräte · ${E.terminals.length} Klemmleisten</div></div>
      <button class="btn sm ghost" data-cad="el-reset">Anderes PDF</button></div>
    ${E.err ? `<div class="warnbox">⚠ ${esc(E.err)}</div>` : ''}
    ${pickMode && pickMode.mode === 'partadd' ? `<div class="banner info"><b>Teile für ${esc(shortBmk(pickMode.bmk))}</b> im 3D-Bild antippen – jedes angetippte Teil kommt dazu, nochmal antippen nimmt es wieder heraus (${(E.map[pickMode.bmk]?.ids || []).length} gewählt). <button class="btn sm primary" data-cad="el-pickcancel">Fertig</button></div>` :
      pickMode && pickMode.mode !== 'wire' ? `<div class="banner info"><b>${pickMode.mode === 'marker' ? 'Position für ' : 'Teil für '}${esc(shortBmk(pickMode.bmk))}</b> jetzt im 3D-Bild antippen. <button class="btn sm ghost" data-cad="el-pickcancel">Abbrechen</button></div>` : ''}
  </div>
  <div class="sect">Geräte und Klemmen im 3D-Modell</div>
  <div class="card" style="padding:8px 12px"><table class="cad-maptab"><colgroup><col style="width:34%"><col><col style="width:40px"></colgroup><tbody>
    ${relevantDevs.map(d => bmkRow(d.bmk, 'dev')).join('')}${termsUsed.map(t => bmkRow(t, 'term')).join('')}
    ${!relevantDevs.length && !termsUsed.length ? '<tr><td colspan="3" class="small muted">Noch nichts zugeordnet. Wähle unten bei „Weitere“ das passende Teil.</td></tr>' : ''}
  </tbody></table>
  ${otherDevs.length || termsOther.length ? `<details id="el-more" style="margin-top:6px" ${elMoreOpen ? 'open' : ''}><summary class="small" style="cursor:pointer">Weitere Kennzeichen im Plan (${otherDevs.length + termsOther.length})</summary><table class="cad-maptab"><colgroup><col style="width:34%"><col><col style="width:40px"></colgroup><tbody>${otherDevs.map(d => bmkRow(d.bmk, 'dev')).join('')}${termsOther.map(t => bmkRow(t, 'term')).join('')}</tbody></table></details>` : ''}
  <p class="tiny" style="margin:6px 0 0">Klemmen, die im Modell fehlen, mit „📍 Position setzen“ einmal im 3D-Bild markieren.</p></div>
  <div class="sect">Verbindungen (${used} für diese Baugruppe)</div>
  <div class="card" style="padding:6px 8px;overflow-x:auto"><table class="cad-ptab el-tab"><thead><tr><th></th><th>von</th><th>nach</th><th>Ader</th></tr></thead><tbody>
    ${sortedConns.map(c => `<tr class="${c.use ? '' : 'off'}"><td><input type="checkbox" data-eluse="${c.id}" ${c.use ? 'checked' : ''} aria-label="verwenden"></td>
      <td><input class="el-in" data-elend="${c.id}:a" value="${esc(short(c.a))}"></td><td><input class="el-in" data-elend="${c.id}:b" value="${esc(short(c.b))}"></td>
      <td><input class="el-in" data-elad="${c.id}" value="${esc([c.color, c.cs].filter(Boolean).join(' '))}" placeholder="—" style="width:80px"></td></tr>`).join('')}
  </tbody></table>
  <button class="btn sm" data-cad="el-add" style="margin-top:6px">+ Verbindung</button></div>
  <button class="btn primary block" data-cad="el-build" style="margin-top:12px" ${used ? '' : 'disabled'}>Verdrahtungsschritte erzeugen (${used})</button>
  <p class="tiny">Die Schritte kommen nach der Verschraubung: je Gerät ein Schritt, dann Brücken und Zuleitungen. Vorhandene Verdrahtungsschritte werden ersetzt.</p>`;
  if (scroller) scroller.scrollTop = keepTop;
  const more = $('#el-more', el); if (more) more.addEventListener('toggle', () => { elMoreOpen = more.open; });
  $$('select[data-elmap]', el).forEach(s => s.addEventListener('change', e => {
    const b = e.target.dataset.elmap, v = e.target.value;
    if (v === '') delete E.map[b];
    else if (v !== 'marker') { const old = E.map[b]; E.map[b] = { type: 'part', ids: old && old.type === 'part' && old.ids.length > 1 ? [+v, ...old.ids.slice(1).filter(x => x !== +v)] : [+v] }; }
    updateUse(); renderIns(); previewBmk(b);
  }));
  $$('input[data-eluse]', el).forEach(i => i.addEventListener('change', e => { const c = E.conns.find(x => x.id === e.target.dataset.eluse); c.use = e.target.checked; c.userSet = true; renderIns(); }));
  $$('input[data-elend]', el).forEach(i => i.addEventListener('change', e => {
    const [id, side] = e.target.dataset.elend.split(':'); const c = E.conns.find(x => x.id === id); const v = parseEnd(e.target.value);
    if (v) { c[side] = v; c.userSet = true; c.use = true; } else toast('Format: X8:1.2 oder → 10.F2 V+');
    regenTexts(); renderIns();
  }));
  $$('input[data-elad]', el).forEach(i => i.addEventListener('change', e => {
    const c = E.conns.find(x => x.id === e.target.dataset.elad); const t = e.target.value.trim().split(/\s+/);
    c.color = t.filter(x => x && !/\d/.test(x) && !/^mm/i.test(x)).join('-'); c.cs = t.filter(x => /\d/.test(x)).join(' ').replace(/(\d)$/, '$1 mm²').replace(/mm² mm²/, 'mm²'); regenTexts();
  }));
}
// Vorschau: zugeordnetes Teil kurz grün zeigen
function previewBmk(b) {
  const ids = elecInit().map[b]?.ids || [];
  if (!ids.length && !(pickMode && pickMode.mode === 'partadd')) return;
  meshes.forEach((m, id) => { m.visible = true; m.position.set(0, 0, 0); ghostMeshes[id].visible = false; m.material = ids.includes(id) ? mats.src : mats.dim; });
  clearArrows(); clearWires(); needRender = true;
  clearTimeout(previewBmk.t);
  if (!(pickMode && pickMode.mode === 'partadd')) previewBmk.t = setTimeout(() => showStep(S.sel), 1800);   // beim Sammeln bleibt alles sichtbar
}

// ======================= Übernahme in den Recorder =======================
async function takeOver() {
  let target = null;
  const linked = S.projectId && API.getProject ? await API.getProject(S.projectId) : null;
  if (linked) {
    const name = [linked.product, linked.variant].filter(Boolean).join(' ') || 'Anleitung';
    const pick = await new Promise(res => API.menu([
      { icon: '🔄', label: `„${name}“ aktualisieren (Schritte werden ersetzt)`, run: () => res('update') },
      { icon: '＋', label: 'Als neue Anleitung anlegen', run: () => res('new') },
    ]).then(() => res(null)));
    if (!pick) return;
    if (pick === 'update') target = linked.id;
  }
  const info = target ? {} : await API.projectForm({ area: 'funkwerk', type: 'vormontage', customer: '', product: S.meta.title, variant: S.meta.art }, 'Als Montageanleitung anlegen', 'Anlegen');
  if (!info) return;
  const stop = API.busy('Bilder werden erzeugt…');
  try {
    const steps = [];
    for (let i = 0; i < S.steps.length; i++) {
      const st = S.steps[i];
      const canvas = renderTo(i, 1600, 1500, '#ffffff');
      const blob = await new Promise(r => canvas.toBlob(r, 'image/jpeg', 0.88));
      if (st.kind === 'wire') {
        steps.push({ title: st.title.slice(0, 70), instructions: st.text, warning: st.note || '', materials: [],
          tools: (st.tools || '').split(',').map(x => x.trim()).filter(Boolean).map(t => ({ tool: t, torque: '' })),
          cables: wiresOf(st).map(c => ({ designation: adern(c) || 'Ader', from: short(c.a), to: short(c.b) })),
          image: { blob, w: 1600, h: 1500 } });
        continue;
      }
      const groups = stepGroups(st);
      const torque = groups.map(g => g.bom?.torque).find(Boolean) || '';
      const toolList = (st.tools || '').split(',').map(x => x.trim()).filter(Boolean);
      const tools = toolList.length ? toolList.map((t, k) => ({ tool: t, torque: k === 0 ? (torque && !/nm/i.test(torque) ? torque + ' Nm' : torque) : '' })) : (torque ? [{ tool: '', torque: /nm/i.test(torque) ? torque : torque + ' Nm' }] : []);
      steps.push({
        title: st.title.slice(0, 70),
        instructions: st.text,
        warning: st.note || '',
        materials: stepMaterials(st).filter(r => r.show).map(r => ({ number: r.bom?.art || '–', description: r.label, quantity: r.qty })),
        tools,
        image: { blob, w: 1600, h: 1500 },
      });
    }
    applyStep(S.sel);
    S.takenAt = Date.now();
    S.projectId = target ? await API.updateFromCad(target, steps, S.sessionId) : await API.createFromCad(Object.assign({}, info, { cadSession: S.sessionId }), steps);
    await saveNow();
  } catch (e) { console.error(e); toast('Übernahme fehlgeschlagen: ' + e.message); }
  finally { stop(); }
}

// ======================= Ereignisse (delegiert) =======================
document.addEventListener('click', e => {
  if (!ROOT || !ROOT.isConnected) return;
  const stepEl = e.target.closest('.cad-step');
  const el = e.target.closest('[data-cad]');
  if (!el && stepEl && ROOT.contains(stepEl)) return clickStep(+stepEl.dataset.i, e);
  if (!el) return;
  const [a, x] = el.dataset.cad.split(':');
  switch (a) {
    case 'up': return moveStep(+el.dataset.i, +el.dataset.i - 1);
    case 'down': return moveStep(+el.dataset.i, +el.dataset.i + 1);
    case 'prev': return select(S.sel - 1);
    case 'next': return select(S.sel + 1);
    case 'ins': { insTab = x; renderInsTabs(); renderPickBox(); const ins = $('.cad-ins', ROOT); if (ins) ins.scrollTop = 0; return renderIns(); }
    case 'explode': S.meta.explode = !S.meta.explode; S.steps.forEach(s => { delete s.view; }); thumbs.clear(); el.setAttribute('aria-pressed', S.meta.explode); renderWork(); return;
    case 'view': { const st = S.steps[S.sel]; st.view = x; thumbs.delete(st.uid); showStep(S.sel); renderWork(); return; }
    case 'ghost': S.meta.ghost = !S.meta.ghost; el.setAttribute('aria-pressed', S.meta.ghost); applyStep(S.sel); return scheduleThumbs();
    case 'camsave': { const st = S.steps[S.sel]; st.cam = { p: camera.position.toArray(), t: controls.target.toArray(), near: camera.near, far: camera.far }; toast('Ansicht für Schritt ' + (S.sel + 1) + ' gemerkt'); thumbs.delete(st.uid); return renderWork(); }
    case 'camauto': S.steps[S.sel].cam = null; showStep(S.sel); return scheduleThumbs();
    case 'regen': { const st = S.steps[S.sel]; st.auto = true; st.toolsEdited = false; return afterChange(); }
    case 'delstep': return deleteStep(S.sel);
    case 'contrast': { const st = S.steps[S.sel]; st.colors = {}; stepGroups(st).forEach((g, i) => g.ids.forEach(id => { st.colors[id] = CONTRAST[i % CONTRAST.length]; })); thumbs.delete(st.uid); renderIns(); showStep(S.sel); return scheduleThumbs(); }
    case 'colreset': { const st = S.steps[S.sel]; delete st.colors; thumbs.delete(st.uid); renderIns(); showStep(S.sel); return scheduleThumbs(); }
    case 'toend': { const i = S.sel; moveStep(i, S.steps.length - 1); return toast(`Schritt ${i + 1} ist jetzt der letzte (Schritt ${S.steps.length})`); }
    case 'tostart': { const i = S.sel, to = S.steps[0]?.kind === 'base' ? 1 : 0; moveStep(i, to); return toast(`Schritt ${i + 1} ist jetzt Schritt ${to + 1}`); }
    case 'merge': { const st = S.steps[S.sel], prev = S.steps[S.sel - 1]; prev.parts.push(...st.parts); st.parts = []; S.sel--; return afterChange(); }
    case 'undo': return undo();
    case 'frame': S.meta.frame = S.meta.frame === false; el.setAttribute('aria-pressed', S.meta.frame !== false); return placeFrame();
    case 'multimove': return moveStepsTo($('#cad-multi-to', ROOT).value);
    case 'multimerge': return mergeSelected();
    case 'multiunit': return unitAction(S.steps.filter(st => stepSel.has(st.uid) && st.kind !== 'wire').flatMap(st => st.parts));
    case 'pickunit': return unitAction([...picked]);
    case 'stepunit': { const st = S.steps[S.sel]; return st ? unitAction(st.parts) : undefined; }
    case 'unit-edit': return editUserUnit(el.dataset.key);
    case 'unitrm': return detachAction([+el.dataset.id]);
    case 'pickdetach': return detachAction([...picked]);
    case 'unit-del': return dissolveUnit(el.dataset.key);
    case 'unit-spin': return spinOff([el.dataset.key]);
    case 'unit-spinall': { const ch = S.meta.children || {}; return spinOff(unitList().filter(g => !ch[g.key]).map(g => g.key)); }
    case 'unit-open': return openSession(el.dataset.id);
    case 'multiclear': stepSel.clear(); return markSteps();
    case 'toolchk': { const u = el.dataset.uid; if (el.checked) toolOff.delete(u); else toolOff.add(u); return renderWork(); }
    case 'toolbundle': return bundleTool();
    case 'redo': return redo();
    case 'pickmove': { const v = $('#cad-pick-to', ROOT).value; const ids = [...picked]; picked.clear(); return movePartsTo(ids, v.startsWith('new') ? v : +v); }
    case 'pickclose': picked.clear(); applyStep(S.sel); return renderPickBox();
    case 'pickel': return assignPickedBmk(el.dataset.how);
    case 'pickel-rm': { histTrack(); const E = elecInit(), b = el.dataset.bmk, m = E.map[b]; if (!m) return; m.ids = (m.ids || []).filter(x => !picked.has(x)); if (!m.ids.length) delete E.map[b]; elPickOpen = true; updateUse(); regenTexts(); thumbs.clear(); scheduleThumbs(); renderIns(); renderPickBox(); return toast(`Zuordnung zu ${shortBmk(b)} gelöst`); }
    case 'picksub': { const ids = el.dataset.ids.split(',').map(Number); picked.clear(); ids.forEach(x => picked.add(x)); rowHover.clear(); applyStep(S.sel); return renderPickBox(); }
    case 'pickunitall': { const u = unitOf(+el.dataset.id); if (!u) return; picked.clear(); u.ids.forEach(x => picked.add(x)); applyStep(S.sel); return renderPickBox(); }
    case 'placedview': { const order = ['show', 'faint', 'hide']; S.meta.placedView = order[(order.indexOf(S.meta.placedView || 'show') + 1) % 3];
      el.textContent = PV_LABEL[S.meta.placedView]; el.setAttribute('aria-pressed', S.meta.placedView !== 'show'); applyStep(S.sel); return; }
    case 'pickhide': return hidePicked(el.dataset.where || 'all');
    case 'unhide-st': { const st = S.steps[S.sel]; if (!st) return; delete st.hide; thumbs.delete(st.uid); scheduleThumbs(); scheduleSave(); renderWork(); return; }
    case 'unhide': hiddenParts.clear(); updateUnhide(); applyStep(S.sel); return;
    case 'pickgo': { const i = +el.dataset.i; picked.clear(); renderPickBox(); return select(i); }
    case 'reseq': {
      el.disabled = true; el.textContent = 'Berechne …';
      return runSequence().then(() => { thumbs.clear(); insTab = 'step'; renderWork(); histTrack(); toast('Reihenfolge neu berechnet'); }).catch(err => toast(err.message));
    }
    case 'restart': S.analyzed = false; return render();
    case 'diagcopy': { const t = diagText(); (navigator.clipboard?.writeText(t) || Promise.reject()).then(() => API.toast('Diagnose kopiert – bitte in den Chat einfügen'), () => { const pre = $('#cad-diag-txt', ROOT); const r = document.createRange(); r.selectNodeContents(pre); getSelection().removeAllRanges(); getSelection().addRange(r); API.toast('Text markiert – mit Strg+C kopieren'); }); return; }
    case 'takeover': return takeOver();
    case 'close': return closeSession();
    case 'sess-open': return resumeSession(el.dataset.id);
    case 'sess-del': {
      const row = el.closest('.cad-sess-row'); const name = row?.querySelector('b')?.textContent || 'Projekt'; const id = el.dataset.id;
      if (row) row.hidden = true;               // erst nach Ablauf des Hinweises wirklich löschen – bis dahin rückgängig
      return API.toast(`„${name}“ gelöscht`, { label: 'Rückgängig', run: () => { if (row) row.hidden = false; }, onTimeout: () => CDB.del(id).then(renderSessions) });
    }
    case 'el-manual': { const E = elecInit(); E.res = { pages: 0, textPages: 0 }; E.conns.push({ id: rid(), a: { kind: 'term', bmk: 'X1', pin: '1' }, b: { kind: 'dev', bmk: 'M1', pin: '+' }, color: '', cs: '', use: true, userSet: true, manual: true }); E.terminals = [...new Set([...E.terminals, 'X1'])]; E.devices = E.devices.some(d => d.bmk === 'M1') ? E.devices : [...E.devices, { bmk: 'M1', desc: 'Gerät' }]; return renderIns(); }
    case 'el-reset': { const E = elecInit(); E.res = null; E.file = null; E.conns = []; E.err = ''; pickMode = null; return renderIns(); }
    case 'el-pick': pickMode = { bmk: el.dataset.bmk, mode: 'part' }; renderIns(); return toast('Teil im 3D-Bild antippen');
    case 'el-pickadd': pickMode = { bmk: el.dataset.bmk, mode: 'partadd' }; renderIns(); previewBmk(el.dataset.bmk); return toast('Weitere Teile im 3D-Bild antippen');
    case 'el-chain': { const E = elecInit(), b = el.dataset.bmk, m = E.map[b]; if (!m || m.type !== 'part') return; m.ids = blockChain(m.ids); updateUse(); regenTexts(); renderIns(); previewBmk(b); thumbs.clear(); scheduleThumbs(); return toast(`${shortBmk(b)}: Block aus ${m.ids.length} Teilen zugewiesen`); }
    case 'el-rmpart': { const E = elecInit(), b = el.dataset.bmk, m = E.map[b]; if (!m) return; m.ids = m.ids.filter(x => x !== +el.dataset.id); if (!m.ids.length) delete E.map[b]; updateUse(); renderIns(); previewBmk(b); thumbs.clear(); return scheduleThumbs(); }
    case 'el-mark': pickMode = { bmk: el.dataset.bmk, mode: 'marker' }; renderIns(); return toast('Stelle im 3D-Bild antippen, an der die Klemme sitzt');
    case 'el-pickcancel': pickMode = null; showStep(S.sel); return renderIns();
    case 'el-add': { const E = elecInit(); E.conns.unshift({ id: rid(), a: { kind: 'term', bmk: E.terminals[0] || 'X1', pin: '1' }, b: { kind: 'dev', bmk: (E.devices[0] || {}).bmk || 'M1', pin: '+' }, color: '', cs: '', use: true, userSet: true, manual: true }); return renderIns(); }
    case 'el-build': return buildWireSteps();
    case 'wire-pos': pickMode = { mode: 'wire', conn: el.dataset.id, side: el.dataset.side, chain: el.dataset.side === 'a' }; renderIns(); return toast('Anschlussstelle im 3D-Bild antippen');
    case 'wire-posrs': { const c = elecInit().conns.find(x => x.id === el.dataset.id); if (c && c.pos) delete c.pos[el.dataset.side]; pickMode = null; thumbs.delete(S.steps[S.sel]?.uid); renderIns(); showStep(S.sel); return scheduleThumbs(); }
    case 'wire-rm': { const st = S.steps[S.sel]; st.wires = st.wires.filter(x => x !== el.dataset.id); return afterChange(); }
  }
});
document.addEventListener('keydown', e => {
  if (!ROOT?.isConnected || !S.analyzed) return;
  const inField = /INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName);
  if ((e.ctrlKey || e.metaKey) && !inField && e.key.toLowerCase() === 'z') { e.preventDefault(); return e.shiftKey ? redo() : undo(); }
  if ((e.ctrlKey || e.metaKey) && !inField && e.key.toLowerCase() === 'y') { e.preventDefault(); return redo(); }
  if (!inField && !e.ctrlKey && !e.metaKey && (e.key === 'h' || e.key === 'H')) {   // H: nur in diesem Schritt ausblenden, Umschalt+H: in allen Schritten
    if (!picked.size) return;
    e.preventDefault(); return hidePicked(e.shiftKey ? 'all' : 'step');
  }
  if (e.key === 'Escape' && stepSel.size && !inField) { stepSel.clear(); return markSteps(); }
  if (e.key === 'Escape' && picked.size) { picked.clear(); applyStep(S.sel); return renderPickBox(); }
  if (inField) return;
  if (e.key === 'ArrowDown' || e.key === 'ArrowRight') { select(S.sel + 1); e.preventDefault(); }
  if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') { select(S.sel - 1); e.preventDefault(); }
});

// Aus einer Anleitung zurück in die 3D-Bearbeitung
export async function openSession(id) {
  if (S.analyzed && S.sessionId === id) { render(); return; }
  if (!(await CDB.get(id))) return toast('Der 3D-Bearbeitungsstand dieser Anleitung ist nicht mehr vorhanden (gelöscht oder anderer Browser/PC).');
  if (S.analyzed) await closeSession();
  return resumeSession(id);
}
export function isReady() { return S.analyzed; }
