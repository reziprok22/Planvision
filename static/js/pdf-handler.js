/**
 * pdf-handler.js - PDF session and page state management
 */

// Shared CSRF helper (Django setzt das Cookie via @ensure_csrf_cookie auf der App-View)
export function getCsrfToken() {
  return document.cookie.split(';').map(c => c.trim())
    .find(c => c.startsWith('csrftoken='))?.split('=')[1] ?? '';
}

// GPU-Dienst vorwärmen (POST /gpu/warmup → model_handler.warm_up): ein Kaltstart
// dauert ~15–30 s. Aufgerufen nur beim Öffnen des Erkennen-Modals — so läuft der
// Start schon, bevor der Nutzer auf „Erkennen“ klickt. Bis 27.11.2026 auch bei
// Upload/Projekt-Öffnen; seit Modal (2 min Leerlauf statt 30 min bei Verda) lief
// der so geweckte Container meist ungenutzt wieder aus. Der Server drosselt selbst
// (pro Worker alle 90 s); hier nur, damit nicht jedes Öffnen eine Anfrage schickt.
// Nicht im Read-Only (darf nicht erkennen) und nicht in der Demo (erkennt nie).
const WARMUP_INTERVAL_MS = 60 * 1000;
let lastWarmup = 0;
export function warmUpDetection() {
  if (window.PLANLI_READ_ONLY) return;
  if (new URLSearchParams(window.location.search).has('demo')) return;
  if (Date.now() - lastWarmup < WARMUP_INTERVAL_MS) return;
  lastWarmup = Date.now();
  fetch('/gpu/warmup', { method: 'POST', headers: { 'X-CSRFToken': getCsrfToken() } })
    .catch(() => {});  // nur ein Vorlauf — scheitert er, wartet die Erkennung eben selbst
}

// Wahrgenommene Helligkeit (sRGB-Koeffizienten) — gemeinsame Basis für die
// Kontrastfarbe von Label-Badges auf Canvas (main.js) und im PDF-Export.
export function isLightColor(hex) {
  const m = typeof hex === 'string' ? hex.match(/^#?([0-9a-f]{6})/i) : null;
  if (!m) return false;
  const c = m[1];
  const r = parseInt(c.slice(0, 2), 16);
  const g = parseInt(c.slice(2, 4), 16);
  const b = parseInt(c.slice(4, 6), 16);
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255 > 0.55;
}

// Geschlossene Linie (Umfang): letzter Punkt = exakte Kopie des ersten. Für
// Fabric-Objekte und serialisierte Annotationen (Canvas-Endpunkte, PDF-Export).
export function isClosedLine(obj) {
  const pts = obj?.points;
  if (obj?.annotationType !== 'line' || !pts || pts.length < 4) return false;
  const a = pts[0], b = pts[pts.length - 1];
  return Math.abs(a.x - b.x) < 1e-6 && Math.abs(a.y - b.y) < 1e-6;
}

// Datei im Browser speichern (Projekt-ZIP, PDF-Exporte, Label-Export). Die
// Objekt-URL erst später freigeben — manche Browser lesen sie nach click() noch.
export function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

// Dateinamen-Basis ohne in Dateinamen verbotene Zeichen (Projekt-ZIP + PDF-Exporte)
export function sanitizeFileBase(name, fallback) {
  return (name || '').replace(/[\\/:*?"<>|]+/g, '_').trim() || fallback;
}

// ── Automatische Textskalierung ───────────────────────────────────────────────
// Alle Canvas-Textgrössen (Labels, Legende, Bemassung, Textfelder) sind Bild-px-
// Werte, abgestimmt auf A4 (~1240 px Kurzseite beim fixen 150-DPI-Server-Render).
// Grössere Formate skalieren mit, damit Text bei "Seite einpassen" lesbar bleibt;
// A4 und kleiner behalten Faktor 1. Gedämpft (Exponent 0.6 statt linear), weil
// grosse Pläne meist auch kleinteiliger gezeichnet sind — linear wirkte der Text
// dort zu wuchtig im Verhältnis zu den Objekten (A3 ≈ 1.2×, A0 ≈ 2.3×). Der
// PDF-Export nutzt denselben Faktor, damit Canvas und Export identisch aussehen.
export function autoFontScale(imgWidth, imgHeight) {
  const shortSide = Math.min(imgWidth || 0, imgHeight || 0);
  if (!shortSide) return 1;
  return Math.min(Math.max(Math.pow(shortSide / 1240, 0.6), 1), 5);
}

let pdfSessionId = null;
let sourcePdfBlobs = {}; // { <sourcePdfIndex>: Blob } — the uploaded PDF(s), 1 = original upload
let pageSettings = {}; // keyed by pageId (see pageManifest)
let pageIdSeq = 0;

// Ordered list of page entries — this IS the page order shown in the app,
// exported to PDF, and saved to ZIP. `sourcePdfIndex`/`sourcePageIndex`
// address the ORIGINAL uploaded PDF this page came from and its page number
// within it (server-rendered as uploads/page_<sourcePdfIndex>_<sourcePageIndex>.jpg,
// see core/views.py _convert_pdf_to_images) — both stay fixed per entry even
// when the entry is duplicated, deleted, or reordered, so AI analysis and PDF
// export always fetch the right source page. `id` is the stable identity used
// everywhere else (pageCanvasData, pageSettings) — see CLAUDE.md "Seiten-Management".
// `name` is optional: a user-given page title ("Grundriss EG"); absent = "Seite N".
// `rotation` is optional: the user's clockwise turn (90/180/270) relative to the
// server render of the source page; absent = 0. imageUrl, width_mm/height_mm and
// the saved pages/ JPG are already in the turned orientation — only the server
// render (analysis) and the source PDF page (export) still need the turn applied.
let pageManifest = []; // [{ id, imageUrl, sourcePdfIndex, sourcePageIndex, width_mm, height_mm, name?, rotation? }]

export function resetPdfState() {
  pdfSessionId = null;
  sourcePdfBlobs = {};
  pageSettings = {};
  pageIdSeq = 0;
  pageManifest = [];
}

function nextPageId() { return String(++pageIdSeq); }

// Getters
export function getPdfSessionId()    { return pdfSessionId; }
export function getPageSettings()    { return pageSettings; }
export function getPageManifest()    { return pageManifest; }
export function getSourcePdfBlob(sourcePdfIndex)  { return sourcePdfBlobs[sourcePdfIndex] || null; }
export function getAllSourcePdfBlobs()            { return { ...sourcePdfBlobs }; }

// Ordered array of image URLs (position-based) — bridge for consumers that
// only care about display order (ZIP save, PDF export, sidebar rendering).
export function getAllPdfPages() { return pageManifest.map(e => e.imageUrl); }

export function getPageEntry(id)      { return pageManifest.find(e => e.id === id) || null; }
export function getPageIndexById(id)  { return pageManifest.findIndex(e => e.id === id) + 1; } // 1-based, 0 = not found

// Setters
export function setPdfSessionId(sessionId) { pdfSessionId = sessionId; }
export function setPageSettings(settings)  { pageSettings = settings; }
export function setSourcePdfBlob(sourcePdfIndex, blob) { sourcePdfBlobs[sourcePdfIndex] = blob; }
export function setAllSourcePdfBlobs(blobs)            { sourcePdfBlobs = { ...blobs }; }

/**
 * Build a fresh manifest after a new upload (all pages share source PDF 1,
 * sourcePageIndex === original position). Replaces any previous project.
 */
export function initPageManifestFromUpload(imageUrls, pageSizes) {
  pageManifest = newManifestEntries(imageUrls, pageSizes, 1);
  return pageManifest;
}

/**
 * Append pages from an additionally uploaded PDF (Seiten-Management "Anhängen")
 * to the end of the manifest. Returns the new entries.
 */
export function appendPagesToManifest(imageUrls, pageSizes, sourcePdfIndex) {
  const newEntries = newManifestEntries(imageUrls, pageSizes, sourcePdfIndex);
  pageManifest.push(...newEntries);
  return newEntries;
}

/**
 * Manifest entries for the pages of one rendered source PDF. pageSizes = the
 * server's page_sizes ([width_mm, height_mm] per page, unrounded).
 */
function newManifestEntries(imageUrls, pageSizes, sourcePdfIndex) {
  return (imageUrls || []).map((url, i) => ({
    id: nextPageId(),
    imageUrl: url,
    sourcePdfIndex,
    sourcePageIndex: i + 1,
    width_mm:  pageSizes?.[i] ? Math.round(pageSizes[i][0]) : null,
    height_mm: pageSizes?.[i] ? Math.round(pageSizes[i][1]) : null,
  }));
}

/**
 * Restore a manifest loaded from a ZIP (already has ids/sourcePdfIndex/sourcePageIndex).
 * Keeps the id counter ahead of any loaded ids so new duplicates never collide.
 */
export function setPageManifest(entries) {
  pageManifest = entries || [];
  const maxId = pageManifest.reduce((max, e) => Math.max(max, parseInt(e.id, 10) || 0), 0);
  pageIdSeq = Math.max(pageIdSeq, maxId);
  return pageManifest;
}

/**
 * Next free source number for "Seiten anhängen". The client owns the
 * numbering — the manifest entries point at these numbers, so the server
 * must store each PDF under exactly the number the client gives it.
 */
export function nextSourcePdfIndex() {
  const indices = Object.keys(sourcePdfBlobs).map(Number);
  return indices.length ? Math.max(...indices) + 1 : 1;
}

/**
 * Make sure a server session exists, re-establishing one from the stored
 * source PDFs if needed (e.g. a project loaded from ZIP was never analyzed
 * yet, so it has no live session). Re-uploads every source PDF — the first
 * via /upload, the rest via /upload_append — so uploads/page_<n>_<i>.jpg
 * exists again for every page in the manifest. Throws if nothing can be done.
 *
 * Each PDF is sent with its OWN number (source_index). The server used to
 * number them gaplessly 1..n; a gap on the client (1, 2, 3, 5, 6) then shifted
 * every later source down, and the next "Anhängen" received a number the
 * client already had and overwrote that PDF — its pages pointed at a foreign
 * PDF from then on (export crash "reading 'node'"). The session is only
 * remembered once ALL sources are up: a half-built session used to stick and
 * caused the same mismatch.
 */
let sessionRebuild = null;

export function ensureServerSession() {
  if (pdfSessionId) return Promise.resolve(pdfSessionId);
  // Analyse und Anhängen können gleichzeitig anfragen — eine Session reicht
  if (!sessionRebuild) {
    sessionRebuild = rebuildServerSession().finally(() => { sessionRebuild = null; });
  }
  return sessionRebuild;
}

async function rebuildServerSession() {
  const blobsAtStart = sourcePdfBlobs;
  const indices = Object.keys(blobsAtStart).map(Number).sort((a, b) => a - b);
  if (!indices.length) {
    throw new Error('Dieses Projekt enthält kein Original-PDF. Bitte das PDF neu hochladen.');
  }

  let sessionId = null;
  for (const idx of indices) {
    const fd = new FormData();
    fd.append('file', new File([blobsAtStart[idx]], 'document.pdf', { type: 'application/pdf' }));
    fd.append('source_index', idx);
    if (sessionId === null) {
      const res = await fetch('/upload', { method: 'POST', body: fd, headers: { 'X-CSRFToken': getCsrfToken() } });
      if (!res.ok) throw new Error('Das Projekt-PDF konnte nicht erneut hochgeladen werden.');
      const data = await res.json();
      if (data.source_index !== idx) throw new Error('Server hat die Quell-Nummer nicht übernommen.');
      sessionId = data.session_id;
    } else {
      fd.append('session_id', sessionId);
      const res = await fetch('/upload_append', { method: 'POST', body: fd, headers: { 'X-CSRFToken': getCsrfToken() } });
      if (!res.ok) throw new Error('Ein angehängtes PDF konnte nicht erneut hochgeladen werden.');
      const data = await res.json();
      if (data.source_index !== idx) throw new Error('Server hat die Quell-Nummer nicht übernommen.');
    }
  }

  // Inzwischen ein anderes Projekt geladen/neu begonnen? Dann gehört diese
  // Session nicht mehr zum Editor-Inhalt.
  if (sourcePdfBlobs !== blobsAtStart) throw new Error('Das Projekt wurde inzwischen gewechselt.');
  pdfSessionId = sessionId;
  return sessionId;
}

// ── Page operations ───────────────────────────────────────────────────────────

/** Duplicate the entry with the given id right after itself. Returns the new entry. */
export function duplicatePageInManifest(id) {
  const idx = pageManifest.findIndex(e => e.id === id);
  if (idx === -1) return null;
  const newEntry = { ...pageManifest[idx], id: nextPageId() };
  if (newEntry.name) newEntry.name = nextCopyName(newEntry.name);
  pageManifest.splice(idx + 1, 0, newEntry);
  return newEntry;
}

/**
 * Name for a duplicated page: "Grundriss" → "Grundriss (1)", next copy
 * "Grundriss (2)" … — counted over the whole manifest, so copying the original
 * or any of its copies always yields the next free number.
 */
function nextCopyName(name) {
  const base = name.replace(/ \(\d+\)$/, '');
  let max = 0;
  for (const e of pageManifest) {
    if (!e.name) continue;
    if (e.name.startsWith(`${base} (`) && /^ \((\d+)\)$/.test(e.name.slice(base.length))) {
      max = Math.max(max, parseInt(e.name.slice(base.length + 2), 10));
    }
  }
  return `${base} (${max + 1})`;
}

/** Set or clear (empty string) the user-given name of a page. Returns true if it changed. */
export function renamePageInManifest(id, name) {
  const entry = pageManifest.find(e => e.id === id);
  if (!entry) return false;
  const clean = (name || '').trim();
  if ((entry.name || '') === clean) return false;
  if (clean) entry.name = clean;
  else delete entry.name;
  return true;
}

/**
 * Display title of a page: its user-given name, else "Seite <position>".
 * Position is 1-based display order.
 */
export function getPageTitle(entry, position) {
  return entry?.name || `Seite ${position}`;
}

/**
 * Turn a page 90° clockwise (Seite drehen, nur Seiten ohne Inhalt — siehe
 * handlePageAction in main.js). Replaces imageUrl with a turned copy and swaps
 * the page format. Returns true on success.
 *
 * Always turns from the same base image instead of the last turned one: every
 * JPEG re-encode costs a little quality. `_base` lives in memory only (not
 * saved); after opening a project the loaded, possibly turned image is the base.
 */
export async function rotatePageInManifest(id) {
  const entry = pageManifest.find(e => e.id === id);
  if (!entry) return false;
  const rotation = ((entry.rotation || 0) + 90) % 360;
  const base = entry._base || { url: entry.imageUrl, rotation: entry.rotation || 0 };
  const turn = (rotation - base.rotation + 360) % 360;
  const url = turn === 0 ? base.url : await rotatedImageUrl(base.url, turn);

  const oldUrl = entry.imageUrl;
  entry._base = base;
  entry.imageUrl = url;
  if (rotation) entry.rotation = rotation;
  else delete entry.rotation;
  [entry.width_mm, entry.height_mm] = [entry.height_mm, entry.width_mm];
  const s = pageSettings[id];
  if (s) [s.format_width, s.format_height] = [s.format_height, s.format_width];

  // Zwischenstufe einer früheren Drehung freigeben, sofern keine Seite sie mehr zeigt
  // (Duplikate teilen sich die URL)
  if (oldUrl !== base.url && oldUrl?.startsWith('blob:') && !pageManifest.some(e => e.imageUrl === oldUrl)) {
    URL.revokeObjectURL(oldUrl);
  }
  return true;
}

/**
 * JPEG copy of an image turned clockwise by 90/180/270°, as blob: URL. The
 * translate/rotate pairs map pixels exactly (no half-pixel offset → no
 * resampling blur on odd sizes).
 */
async function rotatedImageUrl(url, turn) {
  const blob = await (await fetch(url)).blob();
  const bmp = await createImageBitmap(blob);
  const swap = turn !== 180;
  const c = document.createElement('canvas');
  c.width  = swap ? bmp.height : bmp.width;
  c.height = swap ? bmp.width  : bmp.height;
  const ctx = c.getContext('2d');
  ctx.imageSmoothingEnabled = false;
  if (turn === 90)       ctx.translate(c.width, 0);
  else if (turn === 180) ctx.translate(c.width, c.height);
  else                   ctx.translate(0, c.height);
  ctx.rotate(turn * Math.PI / 180);
  ctx.drawImage(bmp, 0, 0);
  bmp.close();
  const out = await new Promise((resolve, reject) =>
    c.toBlob(b => b ? resolve(b) : reject(new Error('Seite konnte nicht gedreht werden.')), 'image/jpeg', 0.85));
  c.width = c.height = 0; // Bitmap-Speicher sofort freigeben (A0 ≈ 140 MB)
  return URL.createObjectURL(out);
}

/** Delete the entry with the given id. Refuses to delete the last remaining page. */
export function deletePageFromManifest(id) {
  if (pageManifest.length <= 1) return false;
  const idx = pageManifest.findIndex(e => e.id === id);
  if (idx === -1) return false;
  pageManifest.splice(idx, 1);
  delete pageSettings[id];
  return true;
}

/** Move the entry with the given id by one slot. direction: -1 = up, +1 = down. */
export function movePageInManifest(id, direction) {
  const idx = pageManifest.findIndex(e => e.id === id);
  if (idx === -1) return false;
  return movePageToIndex(id, idx + direction);
}

/**
 * Seiten in die Reihenfolge `ids` bringen (Mehrfachauswahl verschieben). Nur wenn
 * `ids` genau die vorhandenen Seiten enthält. Returns true if the order changed.
 */
export function setPageOrder(ids) {
  if (ids.length !== pageManifest.length) return false;
  const byId = new Map(pageManifest.map(e => [e.id, e]));
  const next = ids.map(id => byId.get(id));
  if (next.some(e => !e) || new Set(ids).size !== ids.length) return false;
  if (next.every((e, i) => e === pageManifest[i])) return false;
  pageManifest.splice(0, pageManifest.length, ...next);
  return true;
}

/** Move the entry with the given id to position newIdx (Drag & Drop in der Seitenliste). */
export function movePageToIndex(id, newIdx) {
  const idx = pageManifest.findIndex(e => e.id === id);
  if (idx === -1 || idx === newIdx) return false;
  if (newIdx < 0 || newIdx >= pageManifest.length) return false;
  const [entry] = pageManifest.splice(idx, 1);
  pageManifest.splice(newIdx, 0, entry);
  return true;
}
