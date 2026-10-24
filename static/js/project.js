/**
 * project.js – Project management (ZIP save/load + PDF export)
 */

import { setCurrentLabels, getAllLabels } from './labels.js';
import { initSidebarFromProject, getUploadedBaseName, setProjectName, startNewProject, confirmDiscardChanges } from './upload-modal.js';
import { saveProjectAsZip, buildProjectZipBlob, buildProjectManifest, loadProjectFromZip } from './project-zip.js';
import { exportAnnotatedPdfClient, exportReportPdfClient } from './pdf-export-client.js';
import {
  getCsrfToken, warmUpDetection, getPdfSessionId, setPdfSessionId,
  getAllPdfPages, getPageManifest, setPageManifest, getPageSettings, setPageSettings,
  getAllSourcePdfBlobs, setAllSourcePdfBlobs,
} from './pdf-handler.js';

let saveProjectBtn, loadProjectBtn, exportPdfBtn, exportAnnotatedPdfBtn;

// Online-Ablage: aktiv sobald eingeloggt (Flag setzt app.html). currentCloudProjectId
// hält das gerade geöffnete Cloud-Projekt — Speichern überschreibt es dann statt
// ein neues anzulegen. Null = nächstes Speichern legt ein neues Projekt an.
let cloudEnabled = false;
let currentCloudProjectId = null;
let zipFileInput;

export function setupProject(elements) {
  saveProjectBtn        = elements.saveProjectBtn;
  loadProjectBtn        = elements.loadProjectBtn;
  exportPdfBtn          = elements.exportPdfBtn;
  exportAnnotatedPdfBtn = elements.exportAnnotatedPdfBtn;

  // Hidden file input for ZIP import
  zipFileInput          = document.createElement('input');
  zipFileInput.type     = 'file';
  zipFileInput.accept   = '.planli,.plan,.zip';   // .planli = neues Format, .plan/.zip = ältere Testdateien
  zipFileInput.style.display = 'none';
  document.body.appendChild(zipFileInput);

  cloudEnabled = !!window.PLANLI_CLOUD;

  if (saveProjectBtn)        saveProjectBtn.addEventListener('click',        handleSave);
  if (loadProjectBtn)        loadProjectBtn.addEventListener('click',
    () => cloudEnabled ? openDashboard() : zipFileInput.click());
  if (exportPdfBtn)          exportPdfBtn.addEventListener('click',          exportPdf);
  if (exportAnnotatedPdfBtn) exportAnnotatedPdfBtn.addEventListener('click', exportAnnotatedPdf);

  zipFileInput.addEventListener('change', () => {
    const file = zipFileInput.files[0];
    zipFileInput.value = '';
    if (file) importProjectFile(file);
  });
  // Die Upload-Drop-Zone (upload-modal.js) erkennt .planli selbst und importiert darüber
  window.planliImportProjectFile = importProjectFile;

  /** .planli öffnen (Import-Button oder Drop-Zone) und eingeloggt gleich als Cloud-Projekt ablegen. */
  async function importProjectFile(file) {
    // Erst nach der Dateiwahl fragen: ein confirm() vor zipFileInput.click()
    // kann die Nutzer-Aktivierung kosten, die der Datei-Dialog braucht.
    if (!confirmDiscardChanges()) return;
    hideDashboard(); // erst bei tatsächlicher Dateiwahl — Abbrechen lässt die Übersicht offen
    const ok = await handleLoad(file);
    // Import = direkt als neues Cloud-Projekt ablegen — kein zusätzliches
    // manuelles Speichern nötig. (handleLoad hat currentCloudProjectId genullt,
    // saveToCloud legt also neu an und merkt sich die ID fürs Überschreiben.)
    // Read-Only: Ansehen erlaubt, Speichern gäbe 403 — dann gar nicht versuchen.
    if (ok && cloudEnabled && !window.PLANLI_READ_ONLY) {
      await saveToCloud(getUploadedBaseName() || `Planli ${new Date().toLocaleDateString('de-DE')}`);
    }
  }

  // Logo oben links = Link zur Projektübersicht (Dashboard). Als Overlay öffnen
  // statt /app/ neu zu laden, damit ungespeicherte Arbeit erhalten bleibt; das
  // href bleibt als Fallback ohne JS.
  const brandLogo = document.getElementById('brandLogo');
  if (brandLogo && cloudEnabled) {
    brandLogo.addEventListener('click', (e) => { e.preventDefault(); openDashboard(); });
  }

  setupBugReport();
  setupFeedback();
  if (cloudEnabled) setupCloud();
}

/**
 * Gemeinsame Parameter für buildProjectZipBlob() — Projekt-Speichern,
 * Bug-Report-Anhang und Trainingsdaten bauen dasselbe ZIP aus demselben Zustand.
 */
function collectZipParams(projectName) {
  return {
    projectName,
    canvasData:      window.collectAllPagesCanvasData(),
    labels:          getAllLabels(),
    settings:        getPageSettings(),
    pageImageUrls:   getAllPdfPages(),
    sourcePdfBlobs:  getAllSourcePdfBlobs(),
  };
}

// ── Bug report ───────────────────────────────────────────────────────────────

// Modal-Texte/Defaults je Report-Typ. Das Modal wird für Bug-Meldungen und
// Verbesserungsvorschläge wiederverwendet (gemeinsamer Endpoint /report_bug).
const REPORT_PRESETS = {
  bug: {
    title:       'Problem melden',
    intro:       'Beschreibe kurz, was passiert ist und was du erwartet hättest.',
    placeholder: 'Was ist passiert? Bitte füge allfällige Fehlermeldungen hinzu. ',
    attach:      true,   // Projekt/Screenshot standardmässig anhängen
    success:     'Danke! Problem wurde gemeldet ✓',
  },
  suggestion: {
    title:       'Verbesserung vorschlagen',
    intro:       'Was würdest du dir wünschen? Beschreibe deine Idee.',
    placeholder: 'Deine Idee…',
    attach:      false,  // bei Vorschlägen selten nötig, aber optional zuschaltbar
    success:     'Danke für deinen Vorschlag ✓',
  },
};

function setupBugReport() {
  const reportBtn  = document.getElementById('reportBugBtn');
  const suggestBtn = document.getElementById('suggestBtn');
  const modal      = document.getElementById('bugReportModal');
  const closeBtn   = document.getElementById('bugReportModalClose');
  const cancel     = document.getElementById('bugReportCancel');
  const submit     = document.getElementById('bugReportSubmit');
  if (!modal || !submit) return;

  const close = () => { modal.style.display = 'none'; };

  const open = (type) => {
    const preset = REPORT_PRESETS[type] || REPORT_PRESETS.bug;
    const set = (id, prop, val) => { const el = document.getElementById(id); if (el) el[prop] = val; };
    set('bugReportType', 'value', type);
    set('bugReportTitle', 'textContent', preset.title);
    set('bugReportIntro', 'textContent', preset.intro);
    set('bugReportText', 'placeholder', preset.placeholder);
    set('bugReportAttachProject', 'checked', preset.attach);
    set('bugReportAttachScreenshot', 'checked', preset.attach);
    set('bugReportEmail', 'value', '');
    // Anhänge + System-Info-Hinweis nur bei Bug-Meldungen zeigen.
    const extras = document.getElementById('bugReportExtras');
    if (extras) extras.style.display = preset.attach ? '' : 'none';
    modal.style.display = 'block';
    document.getElementById('bugReportText')?.focus();
  };

  reportBtn?.addEventListener('click', () => open('bug'));
  suggestBtn?.addEventListener('click', () => open('suggestion'));
  closeBtn?.addEventListener('click', close);
  cancel?.addEventListener('click', close);
  modal.addEventListener('click', (e) => { if (e.target === modal) close(); });

  submit.addEventListener('click', () => handleBugReportSubmit(close));
}

// Technische Systeminfos zur besseren Nachvollziehbarkeit von Bugs. Bewusst nur
// Geräte-/Umgebungsdaten (kein Tracking) — Viewport/DPR/Zeitzone stehen nicht im
// UA-Header und sind für eine Canvas-App am hilfreichsten.
function collectClientInfo() {
  const nav = navigator || {};
  const scr = window.screen || {};
  let tz = '-';
  try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '-'; } catch { /* ignore */ }
  return [
    `User-Agent: ${nav.userAgent || '-'}`,
    `Plattform: ${nav.userAgentData?.platform || nav.platform || '-'}`,
    `Sprache: ${nav.language || '-'}`,
    `Bildschirm: ${scr.width || '?'}×${scr.height || '?'} px`,
    `Viewport: ${window.innerWidth}×${window.innerHeight} px @ DPR ${window.devicePixelRatio || 1}`,
    `Zeitzone: ${tz}`,
  ].join('\n');
}

async function handleBugReportSubmit(closeModal) {
  const textarea         = document.getElementById('bugReportText');
  const attachProject    = document.getElementById('bugReportAttachProject');
  const attachScreenshot = document.getElementById('bugReportAttachScreenshot');
  const emailInput       = document.getElementById('bugReportEmail');
  const submit           = document.getElementById('bugReportSubmit');

  const reportType = document.getElementById('bugReportType')?.value || 'bug';
  const preset = REPORT_PRESETS[reportType] || REPORT_PRESETS.bug;

  const text = (textarea?.value || '').trim();
  if (!text) {
    alert('Bitte eine kurze Beschreibung eingeben.');
    return;
  }

  submit.disabled = true;
  submit.textContent = 'Wird gesendet…';

  try {
    const fd = new FormData();
    fd.append('text', text);
    fd.append('report_type', reportType);
    if (window.getCurrentPageNumber) fd.append('page', window.getCurrentPageNumber());
    const email = (emailInput?.value || '').trim();
    if (email) fd.append('email', email);
    // Systeminfos nur bei Bug-Meldungen (bei Vorschlägen irrelevant).
    if (reportType === 'bug') fd.append('client_info', collectClientInfo());

    // Attach the current project as ZIP (same content as the save button)
    if (attachProject?.checked && getAllPdfPages().length && window.collectAllPagesCanvasData) {
      const blob = await buildProjectZipBlob(collectZipParams('bug-report'));
      fd.append('project_zip', new File([blob], 'project.zip', { type: 'application/zip' }));
    }

    if (attachScreenshot?.checked && window.getCanvasScreenshotBlob) {
      const shot = await window.getCanvasScreenshotBlob();
      if (shot) fd.append('screenshot', new File([shot], 'screenshot.jpg', { type: 'image/jpeg' }));
    }

    const res = await fetch('/report_bug', {
      method: 'POST',
      body: fd,
      headers: { 'X-CSRFToken': getCsrfToken() },
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || `HTTP ${res.status}`);
    }

    if (textarea) textarea.value = '';
    closeModal();
    const status = showStatus(preset.success);
    updateStatus(status, preset.success, 'success');
  } catch (err) {
    console.error('Bug report error:', err);
    alert('Senden fehlgeschlagen: ' + err.message);
  } finally {
    submit.disabled = false;
    submit.textContent = 'Senden';
  }
}

// ── Feedback (drei feste Fragen, Dankeschön = verlängerte Testphase) ─────────
// UI existiert nur eingeloggt (app.html); die erste Antwort pro User verlängert
// serverseitig die Trial. Banner ("×" ausgeblendet via localStorage) und Modal
// teilen sich den Endpoint /feedback.

const FEEDBACK_BANNER_DISMISSED_KEY = 'feedback_banner_dismissed';

function setupFeedback() {
  const modal  = document.getElementById('feedbackModal');
  const submit = document.getElementById('feedbackSubmit');
  if (!modal || !submit) return;  // nicht eingeloggt → kein Feedback-UI

  const banner = document.getElementById('feedbackBanner');
  const hideBanner = () => { if (banner) banner.style.display = 'none'; };
  try {
    if (localStorage.getItem(FEEDBACK_BANNER_DISMISSED_KEY)) hideBanner();
  } catch { /* ignore */ }

  const open  = () => { modal.style.display = 'block'; document.getElementById('feedbackPositive')?.focus(); };
  const close = () => { modal.style.display = 'none'; };

  document.getElementById('feedbackBtn')?.addEventListener('click', open);
  document.getElementById('feedbackBannerBtn')?.addEventListener('click', open);
  document.getElementById('feedbackBannerClose')?.addEventListener('click', () => {
    hideBanner();
    try { localStorage.setItem(FEEDBACK_BANNER_DISMISSED_KEY, '1'); } catch { /* ignore */ }
  });
  document.getElementById('feedbackModalClose')?.addEventListener('click', close);
  document.getElementById('feedbackCancel')?.addEventListener('click', close);
  modal.addEventListener('click', (e) => { if (e.target === modal) close(); });

  // Freitextfeld nur bei Rolle „Sonstiges" einblenden.
  const roleSel = document.getElementById('feedbackRole');
  const roleOther = document.getElementById('feedbackRoleOther');
  roleSel?.addEventListener('change', () => {
    const show = roleSel.value === 'sonstiges';
    if (roleOther) {
      roleOther.style.display = show ? 'block' : 'none';
      if (show) roleOther.focus(); else roleOther.value = '';
    }
  });

  submit.addEventListener('click', () => handleFeedbackSubmit(close, hideBanner));
}

async function handleFeedbackSubmit(closeModal, hideBanner) {
  const role = (document.getElementById('feedbackRole')?.value || '').trim();
  const roleOther = (document.getElementById('feedbackRoleOther')?.value || '').trim();
  const fields = ['feedbackPositive', 'feedbackImprove', 'feedbackMissing'];
  const [positive, improve, missing] = fields.map(
    (id) => (document.getElementById(id)?.value || '').trim());
  if (!role) {
    alert('Bitte wähle deine Rolle.');
    return;
  }
  if (role === 'sonstiges' && !roleOther) {
    alert('Bitte gib deine Tätigkeit an.');
    return;
  }
  if (!positive || !improve || !missing) {
    alert('Bitte beantworte alle drei Fragen.');
    return;
  }

  const submit = document.getElementById('feedbackSubmit');
  submit.disabled = true;
  submit.textContent = 'Wird gesendet…';

  try {
    const fd = new FormData();
    fd.append('role', role);
    if (role === 'sonstiges') fd.append('role_other', roleOther);
    fd.append('positive', positive);
    fd.append('improve', improve);
    fd.append('missing', missing);

    const res = await fetch('/feedback', {
      method: 'POST',
      body: fd,
      headers: { 'X-CSRFToken': getCsrfToken() },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);

    fields.forEach((id) => { const el = document.getElementById(id); if (el) el.value = ''; });
    const roleEl = document.getElementById('feedbackRole'); if (roleEl) roleEl.value = '';
    const roleOtherEl = document.getElementById('feedbackRoleOther');
    if (roleOtherEl) { roleOtherEl.value = ''; roleOtherEl.style.display = 'none'; }
    closeModal();
    hideBanner();
    const msg = data.reward_granted && data.reward_months
      ? `Danke für dein Feedback! Du kannst Planli nach der Beta-Phase ${data.reward_months} Monate kostenlos nutzen ✓`
      : 'Danke für dein Feedback ✓';
    updateStatus(showStatus(msg), msg, 'success');
    // Das Dankeschön hebt eine bereits abgelaufene Trial wieder auf — dann neu
    // laden, damit der Read-Only-Modus (Server-Flag) tatsächlich verschwindet.
    if (data.reward_granted && window.PLANLI_READ_ONLY) {
      setTimeout(() => location.reload(), 2500);
    }
  } catch (err) {
    console.error('Feedback error:', err);
    alert('Senden fehlgeschlagen: ' + err.message);
  } finally {
    submit.disabled = false;
    submit.textContent = 'Senden';
  }
}

// ── Save ─────────────────────────────────────────────────────────────────────

async function handleSave() {
  if (!getAllPdfPages().length) {
    alert('Bitte zuerst eine Datei hochladen.');
    return;
  }
  if (!window.collectAllPagesCanvasData) {
    alert('Interner Fehler: Canvas-Daten nicht verfügbar.');
    return;
  }

  // Name nach dem hochgeladenen Plan; Fallback auf generischen Namen mit Datum
  const baseName = getUploadedBaseName();
  const projectName = baseName || `Planli ${new Date().toLocaleDateString('de-DE')}`;

  // Eingeloggt: Speichern legt das Projekt online ab ("Projektübersicht").
  // Der Datei-Download bleibt im Menü als ".planli-Datei exportieren".
  if (cloudEnabled) return saveToCloud(projectName);

  const status = showStatus('Projekt wird gespeichert…');
  try {
    await saveProjectAsZip({
      ...collectZipParams(projectName),
      onProgress: (pct) => { status.textContent = `Projekt wird gespeichert… ${pct}%`; }
    });
    window.planliMarkProjectSaved?.();
    updateStatus(status, 'Projekt gespeichert ✓', 'success');
    window.plausible?.('Projekt gespeichert');
  } catch (err) {
    console.error('ZIP save error:', err);
    updateStatus(status, `Fehler: ${err.message}`, 'error');
  }
}

/** Datei-Download (.planli) — bisheriges Speichern, jetzt Menüpunkt. */
async function handleDownload() {
  if (!getAllPdfPages().length) {
    alert('Bitte zuerst eine Datei hochladen.');
    return;
  }
  const projectName = getUploadedBaseName() || `Planli ${new Date().toLocaleDateString('de-DE')}`;
  const status = showStatus('Projekt wird heruntergeladen…');
  try {
    await saveProjectAsZip({
      ...collectZipParams(projectName),
      onProgress: (pct) => { status.textContent = `Projekt wird heruntergeladen… ${pct}%`; }
    });
    window.planliMarkProjectSaved?.();
    updateStatus(status, 'Datei heruntergeladen ✓', 'success');
  } catch (err) {
    updateStatus(status, `Fehler: ${err.message}`, 'error');
  }
}

// ── Load ─────────────────────────────────────────────────────────────────────

async function handleLoad(file) {
  // Lokale Datei geladen → nächstes Speichern legt ein NEUES Cloud-Projekt an.
  // (Beim Öffnen aus der Cloud setzt openCloudProject die ID danach wieder.)
  currentCloudProjectId = null;

  const loader = document.getElementById('loader');
  const status = showStatus('Projekt wird geladen…');
  if (loader) loader.style.display = 'block';

  try {
    const { metadata, canvasData, labels, settings, imageUrls, sourcePdfBlobs } = await loadProjectFromZip(file);

    // Rebuild the page manifest: canvasData.page_manifest carries id/
    // sourcePdfIndex/sourcePageIndex/size in display order (see project-zip.js
    // migrations for older v1/v2 ZIPs); imageUrls (from the ZIP's pages/
    // folder) is in the same order, so we zip them together. width_mm/height_mm
    // backfilled from settings.json for migrated v1 projects, which never
    // stored them there.
    const fullManifest = (canvasData.page_manifest || []).map((entry, i) => ({
      ...entry,
      imageUrl: imageUrls[i],
      // v3-ZIPs, die vor dem Fix in collectAllPagesCanvasData gespeichert
      // wurden, tragen kein sourcePdfIndex — 1 (die Original-PDF) ist für
      // alle Nicht-"Anhängen"-Projekte die korrekte Zuordnung.
      sourcePdfIndex: entry.sourcePdfIndex ?? 1,
      width_mm:  entry.width_mm  ?? Math.round(parseFloat(settings[entry.id]?.format_width)  || 210),
      height_mm: entry.height_mm ?? Math.round(parseFloat(settings[entry.id]?.format_height) || 297),
    }));
    setPageManifest(fullManifest);

    // Restore state
    if (window.initializePageCanvasData) window.initializePageCanvasData(canvasData);
    setPageSettings(settings);
    setPdfSessionId(null);

    if (labels.length > 0) setCurrentLabels(labels);

    // Store the source PDF(s) for frontend export / session re-establishment
    setAllSourcePdfBlobs(sourcePdfBlobs);

    initSidebarFromProject(metadata.project_name);

    const resultsSection = document.getElementById('resultsSection');
    if (resultsSection) resultsSection.style.display = 'block';

    const analyzeBtn = document.getElementById('analyzeCurrentPageBtn');
    if (analyzeBtn) analyzeBtn.disabled = false;
    warmUpDetection();  // GPU startet schon, während der Nutzer sich im Plan orientiert

    // Sync all sidebar scale dropdowns with loaded settings
    if (window.syncAllPageScalesInSidebar) window.syncAllPageScalesInSidebar();

    // Navigate to the first page – loads its settings into UI fields
    if (window.navigateToPageNoAnalysis) window.navigateToPageNoAnalysis(fullManifest[0]?.id);

    document.title = `Planli – ${metadata.project_name}`;
    // Frisch geladen = gespeicherter Stand → keine beforeunload-Warnung,
    // bis der Nutzer tatsächlich etwas ändert.
    window.planliMarkProjectSaved?.();
    updateStatus(status, 'Projekt geladen ✓', 'success');
    return true;
  } catch (err) {
    console.error('ZIP load error:', err);
    updateStatus(status, `Fehler beim Laden: ${err.message}`, 'error');
    return false;
  } finally {
    if (loader) loader.style.display = 'none';
  }
}

/**
 * Demo-Modus: /app?demo=1 (Demo-Button auf der Landingpage) lädt das statisch
 * mitgelieferte, fertig analysierte Demo-Projekt (static/demo/demo.planli)
 * über den normalen ZIP-Lade-Pfad — keine KI-Analyse, keine Serverlast.
 * Wird von main.js am Ende von initApp aufgerufen, denn erst dort stehen die
 * window-Hooks (initializePageCanvasData etc.) bereit, die handleLoad braucht.
 */
export async function maybeLoadDemoProject() {
  if (!new URLSearchParams(window.location.search).has('demo')) return;
  const url = window.PLANLI_DEMO_URL;
  if (!url) return;

  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const blob = await res.blob();
    // Eingeloggt wäre sonst das Dashboard die Startansicht — Demo geht vor.
    hideDashboard();
    // handleLoad zeigt seine eigenen Statusmeldungen (laden/✓/Fehler).
    const ok = await handleLoad(new File([blob], 'Demo.planli', { type: 'application/zip' }));
    if (ok) window.plausible?.('Demo geladen');
  } catch (err) {
    console.warn('Demo load failed:', err);
    const status = showStatus('Demo wird geladen…');
    updateStatus(status, 'Demo konnte nicht geladen werden.', 'error');
  }
}

// ── PDF Export ────────────────────────────────────────────────────────────────

async function sendTrainingData() {
  // Nur mit ausdrücklicher Einwilligung (session-weiter Toggle im Header-Menü,
  // Default aus). Ohne Zustimmung verlässt nichts den Client.
  if (localStorage.getItem('ai_training_consent') !== 'true') return;
  // Server-Session des Projekts: nach Upload gesetzt, bei geöffneten Projekten erst
  // nach der ersten Erkennung bzw. dem ersten Anhängen (ensureServerSession)
  const sessionId = getPdfSessionId();
  if (!sessionId || !window.collectAllPagesCanvasData || !getAllPdfPages().length) return;
  try {
    // Vollständiges, ladbares Projekt-ZIP (identisch zum "Speichern"-Export),
    // damit die Qualität später in der App per "Öffnen" geprüft werden kann.
    const blob = await buildProjectZipBlob(collectZipParams(getUploadedBaseName() || 'training'));
    const fd = new FormData();
    fd.append('session_id', sessionId);
    fd.append('consent', 'true');
    fd.append('project_zip', new File([blob], 'project.zip', { type: 'application/zip' }));
    await fetch('/save_training_data', {
      method: 'POST',
      body: fd,
      headers: { 'X-CSRFToken': getCsrfToken() },
    });
  } catch (err) {
    console.warn('Training data save failed:', err);
  }
}

/** Gemeinsamer Ablauf für beide PDF-Exporte (Bericht + annotierter Plan). */
async function runPdfExport(startMsg, successMsg, exporter, eventName) {
  if (!getAllPdfPages().length) {
    alert('Kein aktiver Plan. Bitte laden Sie zuerst eine Datei hoch oder ein Projekt.');
    return;
  }

  const status = showStatus(startMsg);
  try {
    if (window.saveCurrentPageCanvas) window.saveCurrentPageCanvas();

    const pageCanvasData = window.getPageCanvasData ? window.getPageCanvasData() : {};
    sendTrainingData();
    await exporter({
      pageImageUrls: getAllPdfPages(),
      pageManifest:  getPageManifest(),
      pageCanvasData,
      labels:        getAllLabels(),
      projectName:   getUploadedBaseName() || document.title.replace('Planli – ', '') || 'Planli',
    });
    updateStatus(status, successMsg, 'success');
    window.plausible?.(eventName);
  } catch (err) {
    console.error('PDF export error:', err);
    updateStatus(status, `Fehler: ${err.message}`, 'error');
  }
}

export function exportPdf() {
  return runPdfExport('Bericht wird erstellt…', 'Bericht erstellt ✓', exportReportPdfClient, 'PDF Export: Bericht');
}

export function exportAnnotatedPdf() {
  return runPdfExport('Annotierter Plan wird erstellt…', 'Plan erstellt ✓', (params) =>
    exportAnnotatedPdfClient({ ...params, sourcePdfBlobs: getAllSourcePdfBlobs() }), 'PDF Export: Plan');
}

// ── Status helper ─────────────────────────────────────────────────────────────

function showStatus(msg) {
  const div = document.createElement('div');
  div.className = 'save-status';
  div.textContent = msg;
  document.body.appendChild(div);
  return div;
}

function updateStatus(div, msg, type = 'info') {
  div.textContent = msg;
  if (type === 'success') div.style.backgroundColor = '#4caf50';
  if (type === 'error')   div.style.backgroundColor = '#f44336';
  setTimeout(() => {
    div.style.opacity = '0';
    setTimeout(() => div.remove(), 500);
  }, 3000);
}

// ── Online-Ablage ("Projektübersicht") ───────────────────────────────────────
// Speichern (Ctrl+S) legt das Projekt-ZIP serverseitig ab; das Dashboard ist
// die Startansicht für eingeloggte Nutzer und listet alle Cloud-Projekte.

function setupCloud() {
  document.getElementById('cloudNewProjectBtn')?.addEventListener('click', () => {
    // Macht, was es sagt: leerer Editor mit sichtbarer Drop-Zone. Nie nur das
    // Overlay schliessen — sonst zeigt der Editor das alte Projekt, aber Ctrl+S
    // würde davon ein Duplikat als neues Cloud-Projekt anlegen.
    if (!confirmDiscardChanges()) return;
    currentCloudProjectId = null;
    hideDashboard();
    startNewProject();
  });
  document.getElementById('cloudCloseBtn')?.addEventListener('click', hideDashboard);
  document.getElementById('downloadProjectBtn')?.addEventListener('click', handleDownload);
  document.getElementById('openLocalFileBtn')?.addEventListener('click', () => zipFileInput.click());
  document.getElementById('cloudOpenFileBtn')?.addEventListener('click', () => zipFileInput.click());

  // Linke Options-Spalte: Proxy auf die (im Dashboard ausgeblendeten) Burger-
  // Menü-Einträge — gleiche Handler, keine doppelte Logik. Konto/Abmelden sind
  // direkt Link bzw. POST-Form im Markup.
  const sideProxies = { dashOnboardingBtn: 'onboardingBtn', dashSuggestBtn: 'suggestBtn', dashReportBugBtn: 'reportBugBtn', dashFeedbackBtn: 'feedbackBtn' };
  for (const [sideId, menuId] of Object.entries(sideProxies)) {
    document.getElementById(sideId)?.addEventListener('click',
      () => document.getElementById(menuId)?.click());
  }

  // Frischer PDF-Upload (Dropzone) = neues Projekt → beim Speichern nicht das
  // zuvor geöffnete Cloud-Projekt überschreiben. Hook wird von upload-modal.js
  // nach erfolgreichem Upload aufgerufen.
  window.planliCloudNewUpload = () => { currentCloudProjectId = null; };

  // Klick irgendwo anders schliesst offene "⋯"-Zeilenmenüs
  document.addEventListener('click', closeRowMenus);

  openDashboard(); // Startansicht
}

function closeRowMenus() {
  document.querySelectorAll('.cloud-row-menu.open').forEach(m => m.classList.remove('open'));
}

function hideDashboard() {
  const dash = document.getElementById('cloudDashboard');
  if (dash) dash.style.display = 'none';
  document.body.classList.remove('dashboard-open');
}

async function openDashboard() {
  const dash = document.getElementById('cloudDashboard');
  if (!dash) return;
  dash.style.display = 'block';
  // Dashboard-Modus: blendet die Editor-Aktionen im Header/Menü aus (CSS) und
  // sperrt die Editor-Shortcuts (Keydown-Handler in main.js).
  document.body.classList.add('dashboard-open');
  // "Zurück zum Editor" (✕) nur anbieten, wenn dahinter auch ein Plan geladen ist —
  // beim App-Start führte er sonst in einen leeren Editor.
  const closeBtn = document.getElementById('cloudCloseBtn');
  if (closeBtn) closeBtn.style.display = getAllPdfPages().length ? '' : 'none';
  const listEl = document.getElementById('cloudProjectList');
  try {
    const res = await fetch('/cloud/projects', { headers: { 'X-CSRFToken': getCsrfToken() } });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Laden fehlgeschlagen');
    renderDashboard(data);
  } catch (err) {
    if (listEl) listEl.innerHTML = `<div class="cloud-empty">Fehler: ${err.message}</div>`;
  }
}

function formatBytes(bytes) {
  if (!bytes) return '–';
  const mb = bytes / (1024 * 1024);
  return mb >= 1 ? `${mb.toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

// Ab diesem Anteil am Projektlimit weist die Projektübersicht auf den
// .planli-Export hin — vorher würde der Hinweis nur stören.
const LIMIT_HINT_RATIO = 0.8;

function updateLimitHint(count, limit) {
  const countEl = document.getElementById('cloudProjectCount');
  const hintEl  = document.getElementById('cloudLimitHint');
  const near = limit > 0 && count >= Math.ceil(limit * LIMIT_HINT_RATIO);
  countEl?.classList.toggle('is-near-limit', near);
  if (!hintEl) return;
  hintEl.hidden = !near;
  if (!near) return;
  hintEl.textContent = (count >= limit
      ? 'Deine Online-Ablage ist voll. '
      : `Deine Online-Ablage ist fast voll (noch ${limit - count} frei). `)
    + 'Ältere Projekte kannst du über das ⋯-Menü als .planli-Datei exportieren, '
    + 'aus der Ablage löschen und bei Bedarf wieder importieren.';
}

function renderDashboard({ projects, limit }) {
  const listEl  = document.getElementById('cloudProjectList');
  const countEl = document.getElementById('cloudProjectCount');
  if (countEl) countEl.textContent = `${projects.length} von ${limit} Projekten`;
  updateLimitHint(projects.length, limit);
  if (!listEl) return;

  if (!projects.length) {
    listEl.innerHTML = '<div class="cloud-empty">Noch keine Projekte gespeichert.<br>'
      + 'Starte mit „+ Neues Projekt“ und speichere mit Ctrl+S — dein Projekt erscheint dann hier.</div>';
    return;
  }

  listEl.innerHTML = '';
  projects.forEach(p => {
    const row = document.createElement('div');
    row.className = 'cloud-project-row';

    const name = document.createElement('span');
    name.className = 'cloud-project-name';
    name.textContent = p.name;

    const meta = document.createElement('span');
    meta.className = 'cloud-project-meta';
    meta.textContent = `${p.updated_at} · ${formatBytes(p.size_bytes)}`;

    // "⋯"-Menü pro Zeile: Umbenennen / Duplizieren / .planli-Export / Löschen
    const actions = document.createElement('div');
    actions.className = 'cloud-row-actions';

    const menuBtn = document.createElement('button');
    menuBtn.className = 'cloud-row-btn cloud-row-menu-btn';
    menuBtn.textContent = '⋯';
    menuBtn.title = 'Optionen';

    const menu = document.createElement('div');
    menu.className = 'cloud-row-menu';

    const addItem = (label, onClick, danger = false) => {
      const item = document.createElement('button');
      item.className = 'cloud-row-menu-item' + (danger ? ' danger' : '');
      item.textContent = label;
      item.addEventListener('click', (e) => {
        e.stopPropagation();
        closeRowMenus();
        onClick();
      });
      menu.appendChild(item);
    };

    addItem('Umbenennen', async () => {
      const newName = prompt('Neuer Projektname:', p.name);
      if (!newName || newName.trim() === '' || newName === p.name) return;
      const fd = new FormData();
      fd.append('name', newName.trim());
      const res = await fetch(`/cloud/projects/${p.id}/rename`, {
        method: 'POST', body: fd, headers: { 'X-CSRFToken': getCsrfToken() } });
      if (res.ok) {
        // Ist das Projekt gerade im Editor geöffnet, dort mit umbenennen
        if (currentCloudProjectId === p.id) setProjectName(newName.trim());
        openDashboard();
      } else {
        alert('Umbenennen fehlgeschlagen.');
      }
    });

    // Kopie direkt auf dem Server — statt .planli exportieren + wieder importieren
    addItem('Duplizieren', async () => {
      const res = await fetch(`/cloud/projects/${p.id}/duplicate`, {
        method: 'POST', headers: { 'X-CSRFToken': getCsrfToken() } });
      if (res.ok) {
        openDashboard();
      } else {
        const data = await res.json().catch(() => ({}));
        alert(data.error || 'Duplizieren fehlgeschlagen.');
      }
    });

    // Direkt-Download des gespeicherten ZIPs — ohne das Projekt zu öffnen
    addItem('.planli-Datei exportieren', () => {
      window.location.href = `/cloud/projects/${p.id}/download`;
    });

    addItem('Löschen', async () => {
      if (!confirm(`Projekt „${p.name}“ endgültig löschen?\nTipp: vorher über „⋯“ → „.planli-Datei exportieren“ sichern.`)) return;
      const res = await fetch(`/cloud/projects/${p.id}/delete`, {
        method: 'POST', headers: { 'X-CSRFToken': getCsrfToken() } });
      if (res.ok) {
        if (currentCloudProjectId === p.id) currentCloudProjectId = null;
        openDashboard();
      } else {
        alert('Löschen fehlgeschlagen.');
      }
    }, true);

    menuBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const wasOpen = menu.classList.contains('open');
      closeRowMenus(); // nur ein offenes Menü zugleich
      if (!wasOpen) menu.classList.add('open');
    });

    actions.append(menuBtn, menu);
    row.append(name, meta, actions);
    row.addEventListener('click', () => openCloudProject(p));
    listEl.appendChild(row);
  });
}

async function openCloudProject(p) {
  if (!confirmDiscardChanges()) return;
  const status = showStatus(`„${p.name}“ wird geladen…`);
  try {
    const res = await fetch(`/cloud/projects/${p.id}/download`);
    if (!res.ok) throw new Error('Download fehlgeschlagen');
    const blob = await res.blob();
    hideDashboard();
    await handleLoad(new File([blob], `${p.name}.planli`, { type: 'application/zip' }));
    currentCloudProjectId = p.id; // Speichern überschreibt ab jetzt dieses Projekt
    // Der Cloud-Name gewinnt über den (evtl. veralteten) Namen in der ZIP-metadata —
    // ein Umbenennen im Dashboard wirkt so auch im Editor und in Exporten.
    setProjectName(p.name);
    updateStatus(status, `„${p.name}“ geladen ✓`, 'success');
  } catch (err) {
    updateStatus(status, `Fehler: ${err.message}`, 'error');
  }
}

/**
 * Online speichern per Delta: Der Server hält die Bytes des Projekts bereits,
 * also gehen nur die JSON-Einträge plus die ihm unbekannten Binär-Einträge hoch
 * (typisch ~100 KB statt des kompletten ZIPs — bei der Demo-Datei 0.8 % davon).
 * Umsortieren/Löschen/Duplizieren ändern nur Namen und Reihenfolge, nicht die
 * Bytes, und kosten deshalb keinen Upload.
 */
async function saveToCloud(projectName) {
  const status = showStatus('Projekt wird online gespeichert…');
  try {
    const { manifest, blobs } = await buildProjectManifest(collectZipParams(projectName));

    // Phase 1: Was fehlt dem Server? Er kennt das gespeicherte Projekt und das
    // Zwischenlager — dort liegt auch, was ein abgebrochenes Speichern schon
    // hochgeladen hatte. Scheitert die Abfrage, laden wir alles hoch.
    let missing = [...blobs.keys()];
    try {
      const res = await fetch('/cloud/projects/save/prepare', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRFToken': getCsrfToken() },
        body:    JSON.stringify({ project_id: currentCloudProjectId, hashes: missing }),
      });
      if (res.ok) missing = (await res.json()).missing;
    } catch (e) {
      console.warn('Delta-Abgleich fehlgeschlagen, lade alles hoch:', e);
    }

    // Phase 2: Fehlendes paketweise ins Zwischenlager, Phase 3: Commit mit
    // reinem Manifest. Der Server ist die Instanz, die entscheidet, was ihm
    // fehlt: Meldet er beim Commit noch Einträge nach (Datei zwischenzeitlich
    // weg, Race mit einem zweiten Tab), liefern wir genau die nach.
    await uploadBlobsInBatches(blobs, missing, status);
    let data = await commitCloudSave(projectName, manifest);
    if (data.missing?.length) {
      await uploadBlobsInBatches(blobs, data.missing, status);
      data = await commitCloudSave(projectName, manifest);
    }
    if (data.error) throw new Error(data.error);
    if (!data.id) throw new Error('Speichern unvollständig – bitte erneut versuchen.');

    currentCloudProjectId = data.id;
    window.planliMarkProjectSaved?.();
    updateStatus(status, 'Online gespeichert ✓', 'success');
    window.plausible?.('Projekt online gespeichert');
  } catch (err) {
    console.error('Cloud save error:', err);
    updateStatus(status, `Fehler: ${err.message}`, 'error');
  }
}

// Obergrenzen pro Upload-Paket. Bytes: nginx lässt höchstens 100 MB pro
// Anfrage durch (client_max_body_size) — ein einzelner grosser Blob geht
// trotzdem allein (Original-PDFs sind per MAX_UPLOAD_MB auf 90 MB begrenzt).
// Anzahl: Django lehnt mehr als DATA_UPLOAD_MAX_NUMBER_FILES (100) Dateien ab.
const BLOB_BATCH_BYTES = 40 * 1024 * 1024;
const BLOB_BATCH_FILES = 50;

/** Fehlende Blobs in Paketen ins Zwischenlager des Servers laden (cloud_save_blobs). */
async function uploadBlobsInBatches(blobs, missing, status) {
  const todo = missing.map(hash => [hash, blobs.get(hash)]).filter(([, blob]) => blob);
  const total = todo.reduce((sum, [, blob]) => sum + blob.size, 0);
  let done = 0;
  while (todo.length) {
    const batch = [todo.shift()];
    let bytes = batch[0][1].size;
    while (todo.length && batch.length < BLOB_BATCH_FILES
           && bytes + todo[0][1].size <= BLOB_BATCH_BYTES) {
      bytes += todo[0][1].size;
      batch.push(todo.shift());
    }
    const fd = new FormData();
    for (const [hash, blob] of batch) fd.append(`blob_${hash}`, blob, hash);
    status.textContent = `Projekt wird online gespeichert… ${Math.round(done / total * 100)} %`;
    await cloudPost('/cloud/projects/save/blobs', fd);
    done += bytes;
  }
}

async function commitCloudSave(projectName, manifest) {
  const fd = new FormData();
  // Als Datei-Part, nicht als Formularfeld: Django deckelt Formulardaten auf
  // DATA_UPLOAD_MAX_MEMORY_SIZE (2.6 MB), und canvas_data.json steckt inline im
  // Manifest — ein Projekt mit einigen tausend Annotationen würde sonst beim
  // Speichern mit einem undurchsichtigen Fehler abbrechen. Datei-Uploads zählen
  // nicht gegen dieses Limit.
  fd.append('manifest', new Blob([JSON.stringify(manifest)], { type: 'application/json' }),
            'manifest.json');
  // Name immer mitsenden: beim Überschreiben aktualisiert der Server den
  // Cloud-Namen mit — Editor-Umbenennungen erscheinen so auch im Dashboard.
  fd.append('name', projectName);
  if (currentCloudProjectId) fd.append('project_id', currentCloudProjectId);
  // 409 = "mir fehlen noch Einträge" und ist kein Fehler, sondern die
  // Aufforderung zum zweiten Anlauf.
  return cloudPost('/cloud/projects/save', fd, [409]);
}

/**
 * POST mit verständlichen Fehlern. Ohne das sah der Nutzer bei einem von nginx
 * abgewiesenen oder abgebrochenen Upload nur "Failed to fetch" bzw. gar nichts.
 */
async function cloudPost(url, body, okStatuses = []) {
  let res;
  try {
    res = await fetch(url, { method: 'POST', body, headers: { 'X-CSRFToken': getCsrfToken() } });
  } catch {
    throw new Error('Verbindung zum Server abgebrochen – bitte nochmal speichern.');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok && !okStatuses.includes(res.status)) {
    if (res.status === 413 && !data.error) throw new Error('Datenpaket zu gross für den Server.');
    throw new Error(data.error || `Speichern fehlgeschlagen (HTTP ${res.status})`);
  }
  return data;
}
