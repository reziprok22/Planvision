/**
 * upload-modal.js
 *
 * Handles the left-column drag-and-drop upload zone.
 * No overlay modal – the PDF is uploaded immediately and the main app
 * is ready to use. Analysis is triggered manually per page.
 */

import {
  getCsrfToken,
  initPageManifestFromUpload,
  appendPagesToManifest,
  getPageManifest,
  setSourcePdfBlob,
  ensureServerSession,
  getSourcePdfBlob,
  nextSourcePdfIndex,
  getPageSettings,
  getPageTitle,
} from './pdf-handler.js';
import { clearMipmapCache } from './mipmaps.js';
import Sortable from 'sortablejs';

// ── Internal state ──────────────────────────────────────────────────
// Page data itself (order, ids, image URLs, sizes) lives in pdf-handler.js's
// page manifest — this module is a view over it. Only upload-specific state
// (session, filename) stays local.
let currentSessionId = null;
let currentFileName  = '';

// ── DOM refs ─────────────────────────────────────────────────────────
let dropZone, fileInput, browseLink, fileInfo, fileNameEl,
    changeFileBtn, pageListSection, pageList, pageCountBadge,
    leftLoader, appendFileInput, appendPageBtn;

// ── Seiten-Vorschaubilder ────────────────────────────────────────────
// Die Liste zeigte damals 28×36 px (heute 52×42, .page-thumb in app.html), das Seitenrender
// hat aber 150 DPI. Es direkt als <img src> zu benutzen hiess: eine A1-Seite
// als 3508×4967-Bitmap dekodieren (69.7 MB) für 1008 sichtbare Pixel —
// 17'000-fache Überabtastung, bei 10 Seiten ~700 MB. Der Browser wirft die
// Bitmaps unter diesem Druck wieder weg und muss sie beim nächsten Neuzeichnen
// des Listeneintrags (schon ein :hover reicht) neu dekodieren: das waren die
// 1–2 s Verzögerung beim Drüberfahren.
//
// Deshalb wird pro Bild EINMAL ein kleines Vorschaubild erzeugt.
// createImageBitmap dekodiert direkt heruntergerechnet, statt erst das volle
// Bitmap aufzubauen: 256 px breit ≈ 0.37 MB statt 69.7 MB.
const THUMB_WIDTH = 256;
// Hover-Vorschau: ~384 CSS-px breit, doppelt für HiDPI. Wird erst beim ersten
// Überfahren erzeugt — gleiche Pipeline, gleicher Cache, eigene Grösse.
const PREVIEW_WIDTH = 768;

// Schlüssel ist die Bild-URL (+ Breite), nicht die Seiten-ID: duplizierte
// Seiten teilen sich dasselbe Vorschaubild, und der Neuaufbau der Liste
// (buildPageList wirft sie bei jeder Seiten-Aktion komplett weg) kostet nichts.
const thumbCache = new Map();   // `${width}|${imageUrl}` -> Promise<objectURL>

// Höchstens so viele Seitenbilder gleichzeitig laden und dekodieren. Wer in
// einem grossen Projekt schnell ans Ende scrollt, startete sonst Dutzende
// A0-Downloads + Dekodierungen auf einmal — darunter scheiterten einzelne
// (createImageBitmap/fetch), und genau die letzten Einträge blieben leer.
const THUMB_CONCURRENCY = 3;
let thumbJobsRunning = 0;
const thumbJobQueue = [];

function runThumbJob(job, urgent) {
    return new Promise((resolve, reject) => {
        const start = () => {
            thumbJobsRunning++;
            job().then(resolve, reject).finally(() => {
                thumbJobsRunning--;
                thumbJobQueue.shift()?.();
            });
        };
        if (thumbJobsRunning < THUMB_CONCURRENCY) start();
        // Hover-Vorschau drängelt vor: auf die wartet jemand mit der Maus
        else if (urgent) thumbJobQueue.unshift(start);
        else thumbJobQueue.push(start);
    });
}

function getThumbUrl(imageUrl, width = THUMB_WIDTH) {
    const key = `${width}|${imageUrl}`;
    const cached = thumbCache.get(key);
    if (cached) return cached;

    const pending = runThumbJob(async () => {
        const resp = await fetch(imageUrl);
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const blob   = await resp.blob();
        const bitmap = await createImageBitmap(blob, {
            resizeWidth: width, resizeQuality: width > THUMB_WIDTH ? 'high' : 'medium' });
        const canvas = document.createElement('canvas');
        canvas.width  = bitmap.width;
        canvas.height = bitmap.height;
        canvas.getContext('2d').drawImage(bitmap, 0, 0);
        bitmap.close();
        const small = await new Promise(res => canvas.toBlob(res, 'image/jpeg', 0.8));
        return URL.createObjectURL(small);
    }, width > THUMB_WIDTH).catch(e => {
        // Kein Vorschaubild ist besser als ein hängender Ladezustand — und
        // deutlich besser als der alte Vollbild-Fallback.
        console.warn('Vorschaubild fehlgeschlagen:', e);
        thumbCache.delete(key);
        return '';
    });

    thumbCache.set(key, pending);
    return pending;
}

/** Objekt-URLs freigeben — sonst sammeln sie sich über mehrere Projekte an. */
export function clearThumbCache() {
    hidePagePreview();
    for (const pending of thumbCache.values()) {
        Promise.resolve(pending).then(url => { if (url) URL.revokeObjectURL(url); });
    }
    thumbCache.clear();
}

// Der Observer lädt ein Seitenbild erst, wenn sein Eintrag wirklich sichtbar
// wird — natives loading="lazy" ist grosszügiger darin, was "nahe am Viewport"
// heisst, und das Seitenrender ist ein grosser Download.
let thumbObserver = null;
const THUMB_MAX_RETRIES = 3;

function getThumbObserver() {
    if (thumbObserver) return thumbObserver;
    const root = pageList?.closest('.left-column') || null;
    thumbObserver = new IntersectionObserver((entries, obs) => {
        for (const e of entries) {
            if (!e.isIntersecting) continue;
            const img = e.target;
            const src = img.dataset.src;
            obs.unobserve(img);
            if (!src) continue;
            delete img.dataset.src;
            getThumbUrl(src).then(url => {
                if (url) { img.src = url; return; }
                // Fehlgeschlagen: später erneut versuchen, statt den Eintrag
                // für immer leer zu lassen (getThumbUrl hat den Cache-Eintrag
                // schon entfernt). Nur solange das Bild noch in der Liste hängt.
                const tries = Number(img.dataset.thumbTries || 0) + 1;
                if (tries > THUMB_MAX_RETRIES) return;
                img.dataset.thumbTries = tries;
                setTimeout(() => {
                    if (!img.isConnected) return;
                    img.dataset.src = src;
                    obs.observe(img);
                }, 1000 * tries);
            });
        }
    }, { root, rootMargin: '100px 0px' });
    return thumbObserver;
}

// ── Hover-Vorschau ───────────────────────────────────────────────────
// Verweilt die Maus PREVIEW_DELAY_MS auf einem Vorschaubild, erscheint rechts
// neben der Spalte eine grössere Ansicht. Beim Verlassen bleibt sie noch
// PREVIEW_HIDE_DELAY_MS stehen: wer eine Seite sucht und über mehrere Bilder
// fährt, kreuzt dazwischen Zeilenränder — erreicht er in der Zeit das nächste
// Bild, wechselt die Vorschau sofort, ohne erneut zu warten.
const PREVIEW_DELAY_MS = 400;
const PREVIEW_HIDE_DELAY_MS = 300;
let previewEl = null;
let previewTimer = null;
let previewHideTimer = null;
let previewThumb = null;    // das Vorschaubild, dem die Vorschau gerade gilt

function getPreviewEl() {
    if (previewEl) return previewEl;
    previewEl = document.createElement('div');
    previewEl.className = 'page-hover-preview';
    previewEl.innerHTML = '<img alt=""><div class="page-hover-preview-caption"></div>';
    document.body.appendChild(previewEl);
    return previewEl;
}

function showPagePreview(thumb) {
    const imageUrl = thumb.dataset.imageUrl;
    if (!imageUrl) return;
    previewThumb = thumb;
    const li = thumb.closest('.page-list-item');
    const pos = li?.querySelector('.page-pos')?.textContent || '';
    const name = li?.querySelector('.page-name')?.textContent || '';
    getThumbUrl(imageUrl, PREVIEW_WIDTH).then(url => {
        if (!url || previewThumb !== thumb) return;   // Maus schon weiter
        const el = getPreviewEl();
        const img = el.querySelector('img');
        img.src = url;
        el.querySelector('.page-hover-preview-caption').textContent = `${pos}  ${name}`;
        const place = () => {
            if (previewThumb !== thumb) return;
            // Rechts neben der linken Spalte, vertikal auf Höhe der Zeile,
            // im Fenster gehalten
            const col = thumb.closest('.left-column') || thumb.closest('.page-list');
            const colRect = col.getBoundingClientRect();
            const rowRect = (li || thumb).getBoundingClientRect();
            const h = el.offsetHeight;
            const top = Math.min(Math.max(8, rowRect.top + rowRect.height / 2 - h / 2),
                                 window.innerHeight - h - 8);
            el.style.left = `${colRect.right + 12}px`;
            el.style.top  = `${top}px`;
            el.classList.add('visible');
        };
        if (img.complete) place(); else img.onload = place;
    });
}

function hidePagePreview() {
    clearTimeout(previewTimer);
    clearTimeout(previewHideTimer);
    previewTimer = null;
    previewHideTimer = null;
    previewThumb = null;
    previewEl?.classList.remove('visible');
}

function setupPagePreview() {
    if (!pageList) return;
    pageList.addEventListener('mouseover', e => {
        const thumb = e.target.closest('.page-thumb');
        if (!thumb) return;
        clearTimeout(previewHideTimer);
        previewHideTimer = null;
        if (thumb === previewThumb) return;
        clearTimeout(previewTimer);
        if (previewEl?.classList.contains('visible')) {
            showPagePreview(thumb);
        } else {
            previewTimer = setTimeout(() => showPagePreview(thumb), PREVIEW_DELAY_MS);
        }
    });
    pageList.addEventListener('mouseout', e => {
        const thumb = e.target.closest('.page-thumb');
        if (!thumb || thumb.contains(e.relatedTarget)) return;
        // Wechsel direkt auf ein anderes Vorschaubild: mouseover übernimmt
        if (e.relatedTarget?.closest?.('.page-thumb')) return;
        // Noch nicht sichtbar (Maus zu kurz da): gar nicht erst zeigen
        if (!previewEl?.classList.contains('visible')) { hidePagePreview(); return; }
        clearTimeout(previewHideTimer);
        previewHideTimer = setTimeout(hidePagePreview, PREVIEW_HIDE_DELAY_MS);
    });
    // Klicken, Ziehen und Scrollen beenden die Vorschau
    pageList.addEventListener('mousedown', hidePagePreview);
    pageList.closest('.left-column')?.addEventListener('scroll', hidePagePreview, { passive: true });
}

// ── Callbacks wired by main.js ────────────────────────────────────────
let onPageClickCallback   = null;
let onScaleChangeCallback = null;
let onPageActionCallback  = null; // (action, pageId, value?) => void — duplicate/delete/move/rename

export function setOnPageClick(fn)   { onPageClickCallback = fn; }
export function setOnScaleChange(fn) { onScaleChangeCallback = fn; }
export function setOnPageAction(fn)  { onPageActionCallback = fn; }
// (action, pageIds[]) => Promise|void — Aktionen auf die Mehrfachauswahl
// (duplicate/delete/rotate; reorder: pageIds = neue Reihenfolge aller Seiten)
let onPagesActionCallback = null;
export function setOnPagesAction(fn) { onPagesActionCallback = fn; }

// (pageId) => Anzahl Annotationen der Seite — main.js kennt Canvas und Seitendaten
let pageCountProvider = null;
export function setPageCountProvider(fn) { pageCountProvider = fn; }
// (pageId) => bool — darf die Seite gedreht werden (nur ohne gezeichneten Inhalt)
let pageRotatableProvider = null;
export function setPageRotatableProvider(fn) { pageRotatableProvider = fn; }

const COMMON_SCALES = [20, 50, 100, 200, 500, 1000];

// ── Public API ────────────────────────────────────────────────────────

/**
 * Initialize the upload handler.
 * Must be called once after DOMContentLoaded.
 */
export function setupUploadModal() {
    dropZone             = document.getElementById('leftDropZone');
    fileInput            = document.getElementById('leftFileInput');
    browseLink           = document.getElementById('leftBrowseLink');
    fileInfo             = document.getElementById('leftFileInfo');
    fileNameEl           = document.getElementById('leftFileName');
    changeFileBtn        = document.getElementById('changeFileBtn');
    pageListSection      = document.getElementById('pageListSection');
    pageList             = document.getElementById('pageList');
    pageCountBadge       = document.getElementById('pageCountBadge');
    leftLoader           = document.getElementById('leftLoader');
    appendFileInput      = document.getElementById('appendFileInput');
    appendPageBtn        = document.getElementById('appendPageBtn');

    setupPageSorting();
    setupPagePreview();
    setupPageSelection();

    if (!dropZone || !fileInput) {
        console.warn('Upload handler: DOM elements not found');
        return;
    }

    // ── Drag & Drop ──
    ['dragenter', 'dragover', 'dragleave', 'drop'].forEach(evt => {
        dropZone.addEventListener(evt, e => { e.preventDefault(); e.stopPropagation(); });
    });
    dropZone.addEventListener('dragenter', () => dropZone.classList.add('drag-over'));
    dropZone.addEventListener('dragover',  () => dropZone.classList.add('drag-over'));
    dropZone.addEventListener('dragleave', () => dropZone.classList.remove('drag-over'));
    dropZone.addEventListener('drop', e => {
        dropZone.classList.remove('drag-over');
        if (e.dataTransfer.files.length) handleFiles(e.dataTransfer.files);
    });

    // ── Click on zone or browse link ──
    dropZone.addEventListener('click', () => fileInput.click());
    if (browseLink) browseLink.addEventListener('click', e => { e.stopPropagation(); fileInput.click(); });
    fileInput.addEventListener('change', () => {
        // Kopie vor dem Leeren: FileList ist live an das Input gebunden
        const files = [...fileInput.files];
        fileInput.value = ''; // dieselbe Auswahl darf nochmals "change" auslösen
        if (files.length) handleFiles(files);
    });

    // ── "Change file" button ──
    if (changeFileBtn) changeFileBtn.addEventListener('click', () => {
        if (confirmDiscardChanges()) startNewProject();
    });

    // ── Projektname umbenennen (Klick auf den Namen) ──
    // Der angezeigte Name ist der kanonische Projektname: er landet beim
    // Speichern in der Cloud/ZIP-metadata und benennt Downloads/PDF-Exporte.
    if (fileNameEl) fileNameEl.addEventListener('click', () => {
        if (window.PLANLI_READ_ONLY || !currentFileName) return;
        const newName = prompt('Projektname:', getUploadedBaseName());
        if (!newName || !newName.trim()) return;
        setProjectName(newName.trim());
        // Name steckt in metadata.json/Cloud — erst Speichern macht ihn dauerhaft
        window.planliMarkProjectDirty?.();
    });

    // ── "Seiten anhängen" (append an additional PDF to the current project) ──
    if (appendPageBtn) appendPageBtn.addEventListener('click', () => appendFileInput?.click());
    if (appendFileInput) appendFileInput.addEventListener('change', () => {
        const files = [...appendFileInput.files];
        appendFileInput.value = '';
        if (files.length) handleAppendFiles(files);
    });

}

/**
 * Vor jedem Weg, der das offene Projekt im Editor ersetzt (Cloud-Projekt öffnen,
 * .planli importieren, Neues Projekt): nachfragen, wenn es ungespeicherte
 * Änderungen gibt. beforeunload greift hier nicht — die Seite bleibt ja geladen,
 * nur der Editor-Inhalt wird ausgetauscht. true = weitermachen.
 */
export function confirmDiscardChanges() {
    if (!window.planliProjectIsDirty?.()) return true;
    return confirm('Das aktuelle Projekt hat ungespeicherte Änderungen, die verloren gehen.\n\nTrotzdem fortfahren?');
}

/**
 * Neues Projekt beginnen: Sidebar UND Editor (Canvas, Ergebnis-Spalte) auf den
 * Ausgangszustand zurücksetzen. Bewusst KEIN automatischer Datei-Dialog — der
 * leere Editor zeigt die Drop-Zone, Drag & Drop und "Datei auswählen" stehen
 * gleichwertig offen. Gemeinsamer Flow für "+ Neu" (Sidebar) und
 * "+ Neues Projekt" (Projektübersicht).
 */
export function startNewProject() {
    resetUploadModal();
    if (typeof window.planliResetEditor === 'function') window.planliResetEditor();
    // Beim Einstieg in den leeren Editor die Erstbesuch-Anleitung anbieten
    // (einmalig via localStorage) — bewusst hier statt über der Projektübersicht.
    if (typeof window.planliMaybeShowOnboarding === 'function') window.planliMaybeShowOnboarding();
}

/** Reset all state and UI to initial "waiting for file" */
function resetUploadModal() {
    projectGeneration++;
    currentSessionId   = null;
    currentFileName    = '';
    clearThumbCache();
    clearMipmapCache();
    clearPageSelection();

    if (dropZone)       dropZone.style.display   = 'block';
    if (fileInfo)       fileInfo.style.display    = 'none';
    if (pageListSection) pageListSection.style.display = 'none';
    if (leftLoader)     leftLoader.classList.remove('active');
    if (pageList)       pageList.innerHTML = '';
    if (fileInput)      fileInput.value = '';
}

// ── Accessors used by main.js ─────────────────────────────────────────
export function getSessionId()    { return currentSessionId; }

/**
 * Base name of the currently loaded plan (uploaded filename without extension),
 * used to name saved projects and PDF exports after the plan instead of a
 * generic label. Empty string when nothing is loaded yet.
 */
export function getUploadedBaseName() {
  // Nur echte Dateiendungen strippen — Projektnamen dürfen Punkte enthalten ("Plan v1.2")
  return (currentFileName || '').replace(/\.(pdf|planli|plan|zip)$/i, '').trim();
}

/**
 * Set the canonical project name (rename in the editor, or the cloud name
 * winning over the ZIP's metadata name after opening from "Projektübersicht").
 */
export function setProjectName(name) {
  currentFileName = name;
  if (fileNameEl) fileNameEl.textContent = name;
}

// ── Internal helpers ──────────────────────────────────────────────────

// Limit kommt aus settings.MAX_UPLOAD_MB (app.html -> window.PLANLI_MAX_UPLOAD_MB),
// damit Browser-Vorabcheck und Server-Prüfung nicht auseinanderlaufen koennen.
function maxUploadMb()    { return window.PLANLI_MAX_UPLOAD_MB || 100; }
function maxUploadBytes() { return maxUploadMb() * 1024 * 1024; }

// Mehrere PDFs auf einmal (Drop oder Mehrfachauswahl): Die Reihenfolge, die
// der Browser liefert, ist je nach OS/Dateimanager mal Auswahl-, mal Namens-
// oder Ansichtsreihenfolge — darauf ist kein Verlass. Deshalb fest nach
// Dateinamen, "natürlich" (Plan 2 vor Plan 10): wer nummeriert ("01 UG",
// "02 EG"), bekommt genau seine Reihenfolge, alles andere lässt sich danach
// in der Seitenliste umsortieren.
const fileNameCollator = new Intl.Collator('de', { numeric: true, sensitivity: 'base' });

/**
 * 'pdf', 'planli' (Projekt-ZIP) oder null. Erst Endung/MIME-Typ, sonst die
 * ersten Bytes — manche Dateimanager liefern beim Drop keinen MIME-Typ, und
 * Dateien ohne Endung sollen trotzdem richtig landen. Der Server prüft die
 * PDF-Signatur ohnehin selbst.
 */
async function detectFileKind(file) {
    if (file.type === 'application/pdf' || /\.pdf$/i.test(file.name)) return 'pdf';
    if (/\.(planli|plan|zip)$/i.test(file.name)) return 'planli';
    try {
        const head = new TextDecoder('latin1').decode(await file.slice(0, 1024).arrayBuffer());
        if (head.startsWith('PK\x03\x04')) return 'planli';
        if (head.includes('%PDF-')) return 'pdf';  // Header darf in den ersten 1024 Bytes stehen
    } catch { /* unlesbar → unbekannt */ }
    return null;
}

/** Split files into uploadable PDFs (sorted by name) and rejection messages. */
function prepareFiles(files, kinds) {
    const accepted = [], failed = [];
    files.forEach((file, i) => {
        if (kinds[i] === 'planli') {
            failed.push(`${file.name}: ein .planli-Projekt lässt sich nicht anhängen, nur öffnen („+ Neu“)`);
        } else if (kinds[i] !== 'pdf') {
            failed.push(`${file.name}: keine PDF- oder .planli-Datei`);
        } else if (file.size > maxUploadBytes()) {
            failed.push(`${file.name}: zu gross (max. ${maxUploadMb()} MB)`);
        } else {
            accepted.push(file);
        }
    });
    accepted.sort((a, b) => fileNameCollator.compare(a.name, b.name));
    return { accepted, failed };
}

function reportFailures(title, failed) {
    if (failed.length) alert(`${title}\n\n${failed.join('\n')}`);
}

// Zählt jeden Projektwechsel (Upload, Reset, Öffnen). Ein laufender
// Mehrfach-Upload hängt nur an, solange er noch zum selben Projekt gehört —
// sonst landeten seine restlichen PDFs im inzwischen geöffneten Projekt.
let projectGeneration = 0;

/**
 * Main entry point after one or more files were dropped/selected: the first
 * PDF (by name) starts the project, the rest are appended one after another —
 * strictly sequential, so the server renders only one PDF at a time.
 */
async function handleFiles(fileList) {
    const files = [...fileList];
    const kinds = await Promise.all(files.map(detectFileKind));
    // Ein .planli ist schon ein ganzes Projekt: es wird allein geöffnet, PDFs
    // lassen sich danach wie gewohnt über „Seiten anhängen“ ergänzen.
    const projectIdx = kinds.indexOf('planli');
    if (projectIdx >= 0) {
        await window.planliImportProjectFile?.(files[projectIdx]);
        const skipped = files.filter((_, i) => i !== projectIdx).map(f => f.name);
        reportFailures('Ein .planli-Projekt wird allein geöffnet. Nicht übernommen (PDFs danach über „Seiten anhängen“ ergänzen):', skipped);
        return;
    }
    const { accepted, failed } = prepareFiles(files, kinds);
    let rest = accepted;
    let started = false;
    // Scheitert die erste Datei, eröffnet die nächste das Projekt
    while (!started && rest.length) {
        const [file, ...others] = rest;
        rest = others;
        try {
            await uploadNewProject(file);
            started = true;
        } catch (err) {
            console.error('Upload error:', err);
            failed.push(`${file.name}: ${err.message}`);
        }
    }
    if (started && rest.length) await appendFiles(rest, failed, { navigate: false });
    reportFailures(started ? 'Folgende Dateien wurden nicht übernommen:' : 'Fehler beim Hochladen:', failed);
}

/** Upload a single PDF as a new project. Throws on failure. */
async function uploadNewProject(file) {
    showLoading(true);
    try {
        const formData = new FormData();
        formData.append('file', file);

        const response = await fetch('/upload', { method: 'POST', body: formData, headers: { 'X-CSRFToken': getCsrfToken() } });
        if (!response.ok) {
            const err = await response.json().catch(() => ({}));
            throw new Error(err.error || 'Upload fehlgeschlagen');
        }

        const data = await response.json();
        projectGeneration++;
        currentFileName = file.name;
        currentSessionId = data.session_id;
        const allPages = data.all_pages || [];
        const pageSizes = (data.page_sizes || []).map(s => ({
            width_mm:  Math.round(s[0]),
            height_mm: Math.round(s[1])
        }));

        // Build the page manifest (single source of truth for page order/identity)
        initPageManifestFromUpload(allPages, pageSizes);

        // Online-Ablage: frischer Upload = neues Projekt (nicht das zuvor
        // geöffnete Cloud-Projekt überschreiben)
        if (typeof window.planliCloudNewUpload === 'function') window.planliCloudNewUpload();

        showFileInfo(file.name);
        buildPageList();

        // Tell main.js that upload is ready
        if (typeof window.onUploadReady === 'function') {
            window.onUploadReady({
                session_id:    currentSessionId,
                is_pdf:        data.is_pdf,
                original_file: data.is_pdf ? file : null
            });
        }
    } finally {
        showLoading(false);
    }
}

/**
 * "Seiten anhängen" with one or more PDFs: appended in name order, the view
 * jumps to the first appended page.
 */
async function handleAppendFiles(fileList) {
    const files = [...fileList];
    const { accepted, failed } = prepareFiles(files, await Promise.all(files.map(detectFileKind)));
    if (accepted.length) await appendFiles(accepted, failed, { navigate: true });
    reportFailures('Fehler beim Anhängen:', failed);
}

/**
 * Append PDFs one after another to the current project. Failures are collected
 * in `failed` (the others still go through); stops if the project is switched
 * meanwhile. `navigate`: jump to the first appended page.
 */
async function appendFiles(files, failed, { navigate }) {
    const generation = projectGeneration;
    let jumped = !navigate;
    try {
        for (let i = 0; i < files.length; i++) {
            if (projectGeneration !== generation) {
                failed.push(...files.slice(i).map(f => `${f.name}: nicht angehängt, das Projekt wurde gewechselt`));
                break;
            }
            setAppendButtonBusy(true, files.length > 1 ? `${i + 1}/${files.length}` : '');
            try {
                await appendFile(files[i], generation, !jumped);
                jumped = true;
            } catch (err) {
                console.error('Append error:', err);
                failed.push(`${files[i].name}: ${err.message}`);
            }
        }
    } finally {
        setAppendButtonBusy(false);
    }
}

/**
 * Append one PDF's pages to the current project (Seiten-Management
 * "Anhängen"). Re-establishes a server session first if the project has none
 * yet (e.g. a ZIP-loaded project that was never analyzed). Throws on failure.
 */
async function appendFile(file, generation, navigate) {
    const sessionId = await ensureServerSession();

    // Die Nummer vergibt der Client (siehe nextSourcePdfIndex) — der
    // Server übernimmt sie, statt selbst weiterzuzählen.
    const sourceIndex = nextSourcePdfIndex();
    const formData = new FormData();
    formData.append('session_id', sessionId);
    formData.append('source_index', sourceIndex);
    formData.append('file', file);

    const response = await fetch('/upload_append', { method: 'POST', body: formData, headers: { 'X-CSRFToken': getCsrfToken() } });
    if (!response.ok) {
        const err = await response.json().catch(() => ({}));
        throw new Error(err.error || 'Anhängen fehlgeschlagen');
    }

    const data = await response.json();
    if (projectGeneration !== generation) throw new Error('nicht angehängt, das Projekt wurde gewechselt');
    const pageSizes = (data.page_sizes || []).map(s => ({
        width_mm:  Math.round(s[0]),
        height_mm: Math.round(s[1])
    }));

    // Nie eine vorhandene Quell-PDF überschreiben: deren Seiten zeigten
    // sonst auf eine fremde PDF (Export-Absturz "reading 'node'").
    if (data.source_index !== sourceIndex || getSourcePdfBlob(data.source_index)) {
        throw new Error('Interner Fehler bei der Quell-Nummer – bitte Seite neu laden und nochmals anhängen.');
    }
    setSourcePdfBlob(data.source_index, file);
    const newEntries = appendPagesToManifest(data.all_pages || [], pageSizes, data.source_index);

    buildPageList();
    // Let main.js initialise settings for the new pages (and navigate there)
    if (typeof window.onPagesAppended === 'function') window.onPagesAppended(newEntries, { navigate });
}

// Same spinner treatment as the "Erkennen"-Button (analyze-page-btn.analyzing)
// during the upload/render round trip — reuses its .btn-spinner CSS/keyframes.
const APPEND_BTN_IDLE = '+ Seiten anhängen';
const APPEND_BTN_BUSY = '<svg class="btn-spinner" width="13" height="13" viewBox="0 0 13 13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" xmlns="http://www.w3.org/2000/svg"><circle cx="6.5" cy="6.5" r="4" stroke-dasharray="11 9"/></svg> Wird angehängt…';

function setAppendButtonBusy(busy, progress = '') {
    if (!appendPageBtn) return;
    appendPageBtn.disabled = busy;
    appendPageBtn.classList.toggle('busy', busy);
    appendPageBtn.innerHTML = busy ? `${APPEND_BTN_BUSY}${progress ? ' ' + progress : ''}` : APPEND_BTN_IDLE;
}

function showLoading(active) {
    if (!leftLoader) return;
    leftLoader.classList.toggle('active', active);
    if (dropZone) {
        // Only show drop zone when not loading AND file info is not displayed
        const fileInfoVisible = fileInfo && fileInfo.style.display !== 'none';
        dropZone.style.display = (!active && !fileInfoVisible) ? 'block' : 'none';
    }
}

function showFileInfo(name) {
    if (dropZone) dropZone.style.display = 'none';
    if (fileInfo) {
        fileInfo.style.display = 'flex';
        if (fileNameEl) fileNameEl.textContent = name;
    }
}

/**
 * (Re)build the page list in the left sidebar from the current page manifest.
 * Call after any structural change (upload, ZIP load, duplicate/delete/reorder).
 */
export function buildPageList() {
    if (!pageList || !pageListSection) return;
    hidePagePreview();   // die <li>, an der sie hängt, verschwindet gleich

    const manifest = getPageManifest();
    const activeId = pageList.querySelector('.page-list-item.active')?.dataset.pageId;

    pageList.innerHTML = '';
    if (pageCountBadge) pageCountBadge.textContent = manifest.length;

    const scaleOptions = COMMON_SCALES.map(s =>
        `<option value="${s}" ${s === 100 ? 'selected' : ''}>${s}</option>`
    ).join('');

    manifest.forEach((entry, idx) => {
        const position = idx + 1;
        const sizeText = entry.width_mm ? `${entry.width_mm} × ${entry.height_mm} mm` : '';
        const isFirst = idx === 0;
        const isLast  = idx === manifest.length - 1;
        const canDelete = manifest.length > 1;

        const li = document.createElement('li');
        li.className = 'page-list-item';
        li.dataset.pageId = entry.id;

        const title = getPageTitle(entry, position);
        li.innerHTML = `
            <span class="page-drag-handle" aria-hidden="true" title="Ziehen zum Verschieben">⋮⋮</span>
            <span class="page-pos">${position}</span>
            <span class="page-thumb-wrap">
                <img class="page-thumb"
                     data-src="${entry.imageUrl || ''}"
                     data-image-url="${entry.imageUrl || ''}"
                     alt="Seite ${position}">
                <input type="checkbox" class="page-select" title="Seite auswählen (Shift: Bereich)" aria-label="Seite ${position} auswählen">
            </span>
            <span class="page-label">
                <span class="page-title-row">
                    <span class="page-title" title="Doppelklick zum Umbenennen"><span class="page-name${entry.name ? '' : ' is-default'}">${entry.name ? '' : title}</span></span>
                </span>
                <span class="page-meta">
                    ${sizeText ? `<span class="page-size-hint">${sizeText}</span>` : ''}
                    <button type="button" class="page-scale-text" title="Massstab ändern" data-scale="100">1:100</button>
                    <span class="page-scale-control">
                        <span class="scale-prefix">1:</span>
                        <select class="page-scale-select" data-page-id="${entry.id}">
                            ${scaleOptions}
                            <option value="custom">Eigener…</option>
                        </select>
                        <input type="number" class="page-scale-custom" data-page-id="${entry.id}"
                               min="0.01" step="any" value="100" style="display:none">
                    </span>
                </span>
            </span>
            <span class="page-side">
            <span class="page-count-pill"></span>
            <span class="page-actions">
                <button class="page-action-btn" data-action="up" ${isFirst ? 'disabled' : ''} title="Seite nach oben">▲</button>
                <button class="page-action-btn" data-action="down" ${isLast ? 'disabled' : ''} title="Seite nach unten">▼</button>
                <button class="page-action-btn" data-action="rotate">↻</button>
                <button class="page-action-btn" data-action="duplicate" title="Seite duplizieren">⧉</button>
                <button class="page-action-btn" data-action="delete" ${canDelete ? '' : 'disabled'} title="${canDelete ? 'Seite löschen' : 'Die letzte Seite kann nicht gelöscht werden'}">✕</button>
            </span>
            </span>
        `;

        renderPageCount(li.querySelector('.page-count-pill'), pageCountProvider?.(entry.id) ?? 0);

        // Drehen-Knopf: Zustand erst beim Überfahren prüfen — die Aktionen sind ohnehin
        // nur dann sichtbar, und so muss nicht jede Canvas-Änderung die Liste anfassen
        const rotateBtn = li.querySelector('.page-action-btn[data-action="rotate"]');
        const syncRotateBtn = () => {
            const ok = pageRotatableProvider?.(entry.id) ?? true;
            rotateBtn.disabled = !ok;
            rotateBtn.title = ok ? 'Seite drehen (90° im Uhrzeigersinn)'
                : window.PLANLI_READ_ONLY ? 'Im Nur-Lesen-Modus nicht verfügbar'
                : 'Nur Seiten ohne Annotationen lassen sich drehen';
        };
        syncRotateBtn();
        li.addEventListener('mouseenter', syncRotateBtn);
        li.addEventListener('focusin', syncRotateBtn);

        // Eigener Name als textContent, nie per innerHTML (Nutzereingabe)
        if (entry.name) li.querySelector('.page-name').textContent = entry.name;
        li.querySelector('.page-title').addEventListener('dblclick', e => {
            e.stopPropagation();
            startPageRename(li, entry, position);
        });

        // Scale dropdown logic (stop propagation so page click isn't triggered)
        const scaleControl = li.querySelector('.page-scale-control');
        const scaleSelect  = li.querySelector('.page-scale-select');
        const scaleInput   = li.querySelector('.page-scale-custom');

        const scaleText    = li.querySelector('.page-scale-text');

        // Massstab steht als Text "1:100" neben der Grösse; erst ein Klick zeigt
        // das Dropdown (wird selten geändert, soll keine eigene Zeile belegen).
        // Gültig ist immer der übernommene Wert in scaleText.dataset.scale — Dropdown
        // und Feld sind nur der Entwurf: Escape, ungültige Eingaben und "Eigener…"
        // ohne Eingabe stellen ihn wieder her, statt etwas anderes anzuzeigen oder
        // stillschweigend zu übernehmen.
        let cancelling = false;
        const committedScale = () => parseFloat(scaleText.dataset.scale) || 100;
        const endScaleEdit = () => {
            li.classList.remove('scale-editing');
            syncScaleControls(li, committedScale());
        };
        const commitScale = (value) => {
            if (!(value > 0) || !Number.isFinite(value)) return;   // ungültig → bleibt beim alten
            if (value === committedScale()) return;
            scaleText.dataset.scale = String(value);
            if (onScaleChangeCallback) onScaleChangeCallback(entry.id, value);
        };
        const cancelScaleEdit = () => {
            cancelling = true;   // das Ausblenden löst blur am Feld aus — nicht übernehmen
            endScaleEdit();
            cancelling = false;
        };
        scaleText.addEventListener('click', e => {
            e.stopPropagation();
            li.classList.add('scale-editing');
            if (scaleSelect.value === 'custom') {
                scaleInput.focus();
                scaleInput.select();
                return;
            }
            scaleSelect.focus();
            try { scaleSelect.showPicker?.(); } catch { /* ohne Nutzer-Aktivierung o.ä. — Fokus genügt */ }
        });

        scaleControl.addEventListener('click', e => e.stopPropagation());
        scaleControl.addEventListener('keydown', e => { if (e.key === 'Escape') cancelScaleEdit(); });

        scaleSelect.addEventListener('change', () => {
            if (scaleSelect.value === 'custom') {
                // Mit dem aktuellen Massstab vorbelegen: wegklicken ohne Eingabe ändert nichts
                scaleInput.value = committedScale();
                scaleInput.style.display = 'inline-block';
                scaleInput.focus();
                scaleInput.select();
            } else {
                commitScale(parseFloat(scaleSelect.value));
                endScaleEdit();
            }
        });
        scaleSelect.addEventListener('blur', e => {
            if (cancelling || e.relatedTarget === scaleInput) return;
            if (!li.classList.contains('scale-editing')) return;
            endScaleEdit();
        });

        scaleInput.addEventListener('blur', e => {
            // Wechsel zurück ins Dropdown: weder übernehmen noch schliessen, sonst
            // verschwindet das Dropdown schon beim Anklicken
            if (cancelling || e.relatedTarget === scaleSelect) return;
            if (!li.classList.contains('scale-editing')) return;
            commitScale(parseFloat(scaleInput.value));
            endScaleEdit();
        });
        scaleInput.addEventListener('keydown', e => { if (e.key === 'Enter') scaleInput.blur(); });

        // Page actions (duplicate/delete/move) — stop propagation so it doesn't navigate
        li.querySelector('.page-actions').addEventListener('click', e => {
            e.stopPropagation();
            const btn = e.target.closest('.page-action-btn');
            if (!btn || btn.disabled) return;
            if (onPageActionCallback) onPageActionCallback(btn.dataset.action, entry.id);
        });

        // Auswahl: Checkbox, oder Ctrl/Cmd- bzw. Shift-Klick auf die Zeile (wie im
        // Dateimanager) — beides wechselt die Seite nicht
        // (Häkchen und Hervorhebung setzt syncSelectionUI am Ende)
        const selectBox = li.querySelector('.page-select');
        selectBox.addEventListener('click', e => {
            e.stopPropagation();
            selectPage(entry.id, selectBox.checked, e.shiftKey);
        });

        li.addEventListener('click', e => {
            if (e.shiftKey || e.ctrlKey || e.metaKey) {
                selectPage(entry.id, !selectedPageIds.has(entry.id), e.shiftKey);
                return;
            }
            if (onPageClickCallback) onPageClickCallback(entry.id);
        });

        pageList.appendChild(li);
        getThumbObserver().observe(li.querySelector('.page-thumb'));
    });

    // Der Neuaufbau erzeugt alle Dropdowns mit 1:100 — gespeicherten Massstab
    // wieder eintragen, sonst zeigen nach Umsortieren/Umbenennen alle anderen
    // Seiten einen falschen Wert an
    for (const [pageId, s] of Object.entries(getPageSettings())) {
        if (s && s.plan_scale != null) setPageScaleInSidebar(pageId, s.plan_scale);
    }

    // Restore highlight (rebuilds tear down and recreate all <li> nodes)
    if (activeId) setActivePageInList(activeId);

    // Gelöschte Seiten fallen aus der Auswahl
    for (const id of [...selectedPageIds]) {
        if (!manifest.some(e => e.id === id)) selectedPageIds.delete(id);
    }
    syncSelectionUI();

    pageListSection.style.display = 'block';
}

// ── Mehrfachauswahl ──────────────────────────────────────────────────
// Ausgewählt wird per Seiten-ID; die Auswahl übersteht so jeden Neuaufbau der
// Liste (Umsortieren, Duplizieren …). Die offene Seite ist davon unabhängig.
const selectedPageIds = new Set();
let selectAnchorId = null;   // Ausgangspunkt für Shift-Klick
let bulkBusy = false;

/** Auswahl aufheben (Projektwechsel, Reset, Escape, ×). */
export function clearPageSelection() {
    selectedPageIds.clear();
    selectAnchorId = null;
    syncSelectionUI();
}

/** Auswahl ersetzen, z.B. durch die frisch duplizierten Seiten. */
export function setPageSelection(ids) {
    selectedPageIds.clear();
    for (const id of ids) selectedPageIds.add(id);
    selectAnchorId = ids[ids.length - 1] ?? null;
    syncSelectionUI();
}

/** Ausgewählte IDs in Anzeigereihenfolge. */
function selectedIdsInOrder() {
    return getPageManifest().map(e => e.id).filter(id => selectedPageIds.has(id));
}

/**
 * Eine Seite (oder mit range den Bereich vom letzten Klick bis hierher) aus-
 * oder abwählen — der ganze Bereich bekommt den Zustand der angeklickten Seite.
 */
function selectPage(id, on, range) {
    const ids = getPageManifest().map(e => e.id);
    let targets = [id];
    if (range && selectAnchorId != null && ids.includes(selectAnchorId)) {
        const a = ids.indexOf(selectAnchorId), b = ids.indexOf(id);
        targets = ids.slice(Math.min(a, b), Math.max(a, b) + 1);
    }
    for (const t of targets) {
        if (on) selectedPageIds.add(t); else selectedPageIds.delete(t);
    }
    selectAnchorId = id;
    syncSelectionUI();
}

/** Checkboxen, Zeilen-Hervorhebung, "alle"-Checkbox und Aktionsleiste nachziehen. */
function syncSelectionUI() {
    const total = getPageManifest().length;
    const ids = selectedIdsInOrder();
    const n = ids.length;

    pageList?.classList.toggle('has-selection', n > 0);
    pageList?.querySelectorAll('.page-list-item').forEach(li => {
        const on = selectedPageIds.has(li.dataset.pageId);
        li.classList.toggle('selected', on);
        const box = li.querySelector('.page-select');
        if (box) box.checked = on;
    });

    const all = document.getElementById('pageSelectAll');
    if (all) {
        all.checked = total > 0 && n === total;
        all.indeterminate = n > 0 && n < total;
        all.title = all.checked ? 'Auswahl aufheben' : 'Alle Seiten auswählen';
    }

    const bar = document.getElementById('pageBulkBar');
    if (!bar) return;
    bar.hidden = n === 0;
    bar.classList.toggle('busy', bulkBusy);
    if (n === 0) return;
    document.getElementById('pageBulkCount').textContent =
        n === 1 ? '1 Seite ausgewählt' : `${n} Seiten ausgewählt`;

    // Massstab: gemeinsamer Wert, sonst "gemischt"
    const scales = new Set(ids.map(id => parseFloat(getPageSettings()[id]?.plan_scale) || 100));
    const select = document.getElementById('pageBulkScale');
    const custom = document.getElementById('pageBulkScaleCustom');
    if (select && document.activeElement !== select && document.activeElement !== custom) {
        const common = scales.size === 1 ? [...scales][0] : null;
        const opts = [...COMMON_SCALES];
        if (common != null && !opts.includes(common)) opts.push(common);
        opts.sort((a, b) => a - b);
        select.innerHTML =
            (common == null ? '<option value="" selected disabled>gemischt</option>' : '') +
            opts.map(s => `<option value="${s}"${s === common ? ' selected' : ''}>1:${s}</option>`).join('') +
            '<option value="custom">Eigener…</option>';
        custom.hidden = true;
    }

    syncBulkButtons(ids);
}

/** Drehen/Löschen der Leiste nur, wenn es für die Auswahl etwas zu tun gibt. */
function syncBulkButtons(ids = selectedIdsInOrder()) {
    const rotateBtn = document.querySelector('.page-bulk-btn[data-bulk="rotate"]');
    const deleteBtn = document.querySelector('.page-bulk-btn[data-bulk="delete"]');
    if (rotateBtn) {
        const turnable = ids.filter(id => pageRotatableProvider?.(id) ?? true).length;
        rotateBtn.disabled = turnable === 0;
        rotateBtn.title = window.PLANLI_READ_ONLY ? 'Im Nur-Lesen-Modus nicht verfügbar'
            : turnable === 0 ? 'Nur Seiten ohne Annotationen lassen sich drehen'
            : turnable < ids.length ? `${turnable} von ${ids.length} Seiten drehen (die übrigen enthalten Annotationen)`
            : 'Ausgewählte Seiten drehen (90° im Uhrzeigersinn)';
    }
    if (deleteBtn) {
        const all = ids.length >= getPageManifest().length;
        deleteBtn.disabled = all;
        deleteBtn.title = all ? 'Mindestens eine Seite muss bleiben' : 'Ausgewählte Seiten löschen';
    }
}

async function runBulkAction(action) {
    const ids = selectedIdsInOrder();
    if (bulkBusy || !ids.length || !onPagesActionCallback) return;
    bulkBusy = true;
    syncSelectionUI();
    try {
        await onPagesActionCallback(action, ids);
    } finally {
        bulkBusy = false;
        syncSelectionUI();
    }
}

/** Einen Massstab für alle ausgewählten Seiten übernehmen (wie einzeln gesetzt). */
function applyBulkScale(value) {
    if (!(value > 0) || !Number.isFinite(value)) return;
    for (const id of selectedIdsInOrder()) {
        if ((parseFloat(getPageSettings()[id]?.plan_scale) || 100) === value) continue;
        setPageScaleInSidebar(id, value);
        if (onScaleChangeCallback) onScaleChangeCallback(id, value);
    }
}

function setupPageSelection() {
    const all = document.getElementById('pageSelectAll');
    all?.addEventListener('change', () => {
        // "alle" an, sobald nicht schon alles ausgewählt ist (auch aus dem Teil-Zustand)
        const everything = selectedIdsInOrder().length === getPageManifest().length;
        if (everything) clearPageSelection();
        else setPageSelection(getPageManifest().map(e => e.id));
    });

    const bar = document.getElementById('pageBulkBar');
    if (!bar) return;
    bar.addEventListener('click', e => {
        const btn = e.target.closest('.page-bulk-btn');
        if (!btn || btn.disabled) return;
        if (btn.dataset.bulk === 'clear') clearPageSelection();
        else runBulkAction(btn.dataset.bulk);
    });
    // Annotationen auf der offenen Seite können sich seit dem Auswählen geändert haben
    bar.addEventListener('mouseenter', () => syncBulkButtons());

    const select = document.getElementById('pageBulkScale');
    const custom = document.getElementById('pageBulkScaleCustom');
    select.addEventListener('change', () => {
        if (select.value === 'custom') {
            custom.value = '';
            custom.hidden = false;
            custom.focus();
            return;
        }
        applyBulkScale(parseFloat(select.value));
        select.blur();
        syncSelectionUI();
    });
    let cancelling = false;
    custom.addEventListener('keydown', e => {
        e.stopPropagation();   // Editor-Hotkeys nicht auslösen
        if (e.key === 'Enter') custom.blur();
        if (e.key === 'Escape') { cancelling = true; custom.blur(); cancelling = false; }
    });
    custom.addEventListener('blur', () => {
        // Leer, ungültig oder Escape: nichts übernehmen, Leiste zeigt wieder den Stand
        if (!cancelling) applyBulkScale(parseFloat(custom.value));
        custom.hidden = true;
        syncSelectionUI();
    });

    // Escape hebt die Auswahl auf, solange der Fokus in der Seitenliste liegt
    // (sonst gehört Escape dem Canvas — Zeichnen abbrechen o.ä.)
    pageListSection?.addEventListener('keydown', e => {
        if (e.key !== 'Escape' || !selectedPageIds.size) return;
        if (e.target.closest?.('.page-name-input, .page-scale-control, #pageBulkScaleCustom')) return;
        clearPageSelection();
        e.target.blur?.();
    });
}

/**
 * Drag & Drop in der Seitenliste. Die <ul> bleibt über alle Neuaufbauten
 * bestehen (buildPageList ersetzt nur die <li>), daher genügt eine Instanz.
 * Gezogen wird nur am Griff — über die ganze Zeile verrutschte beim Klicken
 * auf eine Seite zu leicht etwas. forceFallback: kein natives HTML5-DnD, das
 * sonst mit dem Datei-Drop der Sidebar und dem Browser-Geisterbild in
 * Konflikt käme (und auf Touch gar nicht ginge).
 */
function setupPageSorting() {
    if (!pageList) return;
    Sortable.create(pageList, {
        handle: '.page-drag-handle',
        animation: 150,
        forceFallback: true,
        fallbackOnBody: true,
        ghostClass: 'page-sort-ghost',
        dragClass: 'page-sort-drag',
        onStart: evt => {
            // Gezogen wird eine ausgewählte Zeile: die ganze Auswahl kommt mit.
            // Die übrigen ausgewählten Zeilen bleiben gedimmt stehen (ausblenden
            // liesse die Liste unter dem Cursor springen), die gezogene trägt die Anzahl.
            // Nur für eine zusammenhängende Auswahl — verstreute Seiten zu einem Block
            // zusammenzuziehen war verwirrlich; dann wandert nur die gezogene Zeile.
            const ids = selectedIdsInOrder();
            if (ids.length < 2 || !selectedPageIds.has(evt.item.dataset.pageId)) return;
            const all = getPageManifest().map(e => e.id);
            const first = all.indexOf(ids[0]);
            if (all.indexOf(ids[ids.length - 1]) - first !== ids.length - 1) return;
            pageList.querySelectorAll('.page-list-item.selected').forEach(li => {
                if (li !== evt.item) li.classList.add('page-sort-carried');
            });
            const badge = document.createElement('span');
            badge.className = 'page-sort-badge';
            badge.textContent = `${ids.length} Seiten`;
            Sortable.ghost?.appendChild(badge);
        },
        onEnd: evt => {
            const carried = pageList.querySelectorAll('.page-sort-carried');
            carried.forEach(li => li.classList.remove('page-sort-carried'));
            if (!carried.length) {
                if (evt.oldIndex === evt.newIndex) return;
                if (onPageActionCallback) onPageActionCallback('move', evt.item.dataset.pageId, evt.newIndex);
                return;
            }
            // Neue Reihenfolge aus dem DOM: die Auswahl landet als Block (in ihrer
            // bisherigen Reihenfolge) dort, wo die gezogene Zeile abgelegt wurde
            const dragged = evt.item.dataset.pageId;
            const moving = selectedIdsInOrder();
            const order = [...pageList.querySelectorAll('.page-list-item')]
                .map(li => li.dataset.pageId)
                .filter(id => id === dragged || !selectedPageIds.has(id))
                .flatMap(id => id === dragged ? moving : [id]);
            if (onPagesActionCallback) onPagesActionCallback('reorder', order);
            else buildPageList();
        },
    });
}

/**
 * Text "1:N", Dropdown und eigenes Feld einer Zeile auf einen Massstab setzen.
 * Der Text kommt nur aus dem übernommenen Wert, nie aus einem halb getippten Feld.
 */
function syncScaleControls(li, scale) {
    const text   = li?.querySelector('.page-scale-text');
    const select = li?.querySelector('.page-scale-select');
    const input  = li?.querySelector('.page-scale-custom');
    if (!text || !select) return;
    text.dataset.scale = String(scale);
    text.textContent = `1:${scale}`;
    if (COMMON_SCALES.includes(scale)) {
        select.value = String(scale);
        if (input) input.style.display = 'none';
    } else {
        select.value = 'custom';
        if (input) { input.value = scale; input.style.display = 'inline-block'; }
    }
}

function renderPageCount(pill, count) {
    if (!pill) return;
    // 0 bleibt leer: eine Null pro Seite wäre nur Rauschen
    pill.textContent = count > 0 ? String(count) : '';
    pill.title = count === 1 ? '1 Annotation' : `${count} Annotationen`;
    pill.hidden = count === 0;
}

/** Live-Update des Zählers einer Seite (nach jeder Änderung auf dem Canvas). */
export function updatePageCountInList(pageId, count) {
    renderPageCount(pageList?.querySelector(`.page-list-item[data-page-id="${pageId}"] .page-count-pill`), count);
}

/**
 * Inline-Umbenennen einer Seite: ersetzt den Titel durch ein Eingabefeld.
 * Enter/Verlassen übernimmt, Escape bricht ab, leer = zurück auf "Seite N".
 */
function startPageRename(li, entry, position) {
    if (window.PLANLI_READ_ONLY) return;
    const titleEl = li.querySelector('.page-title');
    if (!titleEl || titleEl.querySelector('input')) return;

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'page-name-input';
    input.maxLength = 80;
    input.value = entry.name || '';
    input.placeholder = `Seite ${position}`;
    titleEl.replaceChildren(input);
    input.focus();
    input.select();

    let done = false;
    const finish = (commit) => {
        if (done) return;
        done = true;
        // Callback baut die Liste neu auf (auch beim Abbrechen: alter Titel zurück)
        if (onPageActionCallback) onPageActionCallback('rename', entry.id, commit ? input.value : (entry.name || ''));
    };
    input.addEventListener('keydown', e => {
        e.stopPropagation(); // Editor-Hotkeys (Werkzeuge, Entf …) nicht auslösen
        if (e.key === 'Enter')  { e.preventDefault(); finish(true); }
        if (e.key === 'Escape') { e.preventDefault(); finish(false); }
    });
    input.addEventListener('blur', () => finish(true));
    // Klicks ins Feld sollen nicht die Seite wechseln
    input.addEventListener('click', e => e.stopPropagation());
    input.addEventListener('dblclick', e => e.stopPropagation());
}

/**
 * Initialize the sidebar for a loaded project (no file upload flow).
 * Mirrors what uploadNewProject() does after a successful upload. Assumes the page
 * manifest has already been restored via pdf-handler's setPageManifest().
 */
export function initSidebarFromProject(projectName) {
  // Drop any session from a previously uploaded file — otherwise analyses of
  // the loaded project would run against the old project's server session
  projectGeneration++;
  currentSessionId  = null;
  currentFileName   = projectName;
  // Vorschaubilder des vorher geöffneten Projekts freigeben (ein Projekt kann
  // direkt aus der Projektübersicht heraus gewechselt werden, ohne Reset)
  clearThumbCache();
  clearMipmapCache();
  clearPageSelection();

  showFileInfo(projectName);
  buildPageList();
  const firstId = getPageManifest()[0]?.id;
  if (firstId) setActivePageInList(firstId);
}

/**
 * Update the scale dropdown for a specific page from outside (e.g. after ZIP load).
 */
export function setPageScaleInSidebar(pageId, scale) {
    const select = document.querySelector(`.page-scale-select[data-page-id="${pageId}"]`);
    const value  = parseFloat(scale);
    if (!select || !(value > 0)) return;
    syncScaleControls(select.closest('.page-list-item'), value);
}

/**
 * Set the active page highlight in the sidebar list.
 * Called from main.js when page changes.
 */
export function setActivePageInList(pageId) {
    document.querySelectorAll('.page-list-item').forEach(el => {
        el.classList.toggle('active', el.dataset.pageId === String(pageId));
    });
}

