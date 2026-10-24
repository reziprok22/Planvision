/**
 * labels.js - Unified label management system with inline editing
 * Part of the Fenster-Erkennungstool project
 */

import Sortable from 'sortablejs';
import { isLightColor } from './pdf-handler.js';

// DOM references
let labelManagerModal;
let manageLabelBtn;
let closeModalBtn;
let labelTableBody;
let addLabelBtn;
let importLabelsBtn;
let exportLabelsBtn;
let applyChangesBtn;
let cancelChangesBtn;

// Default unified labels - will be loaded from JSON file
let defaultLabels = [];

// Current unified labels
let currentLabels;
let originalLabels; // For cancel functionality
let hasUnsavedChanges = false;

/**
 * Load default labels from JSON file
 */
async function loadDefaultLabels() {
  try {
    const response = await fetch('/static/config/default_labels.json');
    if (!response.ok) {
      throw new Error(`HTTP error! status: ${response.status}`);
    }
    defaultLabels = await response.json();
  } catch (error) {
    console.error('Fehler beim Laden der Default-Labels:', error);
    // Fallback auf leeres Array
    defaultLabels = [];
  }
}

/**
 * Initialize labels module
 */
export async function setupLabels(elements) {
  // Lade zuerst die Default-Labels
  await loadDefaultLabels();
  
  // Store DOM references
  labelManagerModal = elements.labelManagerModal;
  manageLabelBtn = elements.manageLabelBtn;
  closeModalBtn = elements.closeModalBtn;
  labelTableBody = elements.labelTableBody;
  addLabelBtn = elements.addLabelBtn;
  importLabelsBtn = elements.importLabelsBtn;
  exportLabelsBtn = elements.exportLabelsBtn;

  // Get batch action buttons
  applyChangesBtn = document.getElementById('applyChangesBtn');
  cancelChangesBtn = document.getElementById('cancelChangesBtn');

  // Initialize labels from localStorage or defaults
  currentLabels = JSON.parse(localStorage.getItem('unifiedLabels')) || [...defaultLabels];

  // Set up event listeners
  manageLabelBtn.addEventListener('click', openLabelManager);
  closeModalBtn.addEventListener('click', closeLabelManager);
  
  // Window click to close modal
  window.addEventListener('click', function(event) {
    if (event.target === labelManagerModal) {
      if (hasUnsavedChanges) {
        if (confirm('You have unsaved changes. Close without saving?')) {
          cancelChanges();
          closeLabelManager();
        }
      } else {
        closeLabelManager();
      }
    }
  });
  
  // Button event listeners
  addLabelBtn.addEventListener('click', showAddLabelForm);
  importLabelsBtn.addEventListener('click', importLabels);
  exportLabelsBtn.addEventListener('click', exportLabels);
  applyChangesBtn.addEventListener('click', applyAllChanges);
  cancelChangesBtn.addEventListener('click', cancelChanges);

  // Delegated listeners for the label table — rows are re-rendered on every
  // refresh, so all row interaction is handled once here instead of re-binding
  labelTableBody.addEventListener('input', function(event) {
    const input = event.target;
    if (input.classList.contains('opacity-slider')) {
      const opacityValue = input.nextElementSibling;
      if (opacityValue && opacityValue.classList.contains('opacity-value')) {
        opacityValue.textContent = input.value + '%';
      }
      input.title = `Opacity: ${input.value}%`;
    }
    if (input.classList.contains('inline-edit') && input.dataset.id) {
      handleInlineEdit(event);
    }
  });

  labelTableBody.addEventListener('click', function(event) {
    const btn = event.target.closest('button');
    if (!btn) return;
    if (btn.classList.contains('save-label-btn')) {
      saveNewLabel();
    } else if (btn.classList.contains('copy-label-btn')) {
      copyLabel(parseInt(btn.dataset.id));
    } else if (btn.classList.contains('delete-label-btn')) {
      // Ohne data-id ist es der Abbrechen-Button der "Neues Label"-Zeile
      if (btn.dataset.id) {
        deleteLabel(parseInt(btn.dataset.id));
      } else {
        hideForm();
      }
    } else if (btn.classList.contains('layer-move-btn')) {
      moveLabelLayer(parseInt(btn.dataset.id), btn.dataset.direction);
    }
  });

  // Drag & Drop der Ebenen-Reihenfolge — nur am Griff, die Zeile ist voller
  // Eingabefelder. Die "Neues Label"-Zeile hat kein data-label-id und bleibt fix.
  Sortable.create(labelTableBody, {
    handle: '.label-drag-handle',
    draggable: 'tr[data-label-id]',
    animation: 150,
    forceFallback: true,
    // Klon bleibt im tbody, sonst greifen die #labelTable-Stile nicht
    ghostClass: 'label-sort-ghost',
    dragClass: 'label-sort-drag',
    // Der schwebende Klon einer <tr> verliert die Spaltenbreiten der Tabelle —
    // vorher auf jeder Zelle festschreiben (cloneNode übernimmt Inline-Styles)
    onChoose: evt => {
      for (const td of evt.item.children) td.style.width = td.offsetWidth + 'px';
    },
    onUnchoose: evt => {
      for (const td of evt.item.children) td.style.width = '';
    },
    onEnd: evt => {
      if (evt.oldIndex === evt.newIndex) return;
      moveLabelToIndex(parseInt(evt.item.dataset.labelId), evt.newDraggableIndex);
    },
  });

  labelTableBody.addEventListener('keydown', function(event) {
    if (event.key === 'Enter' && event.target.id === 'newLabel-name') {
      saveNewLabel();
    }
  });

  // Update UI with current labels
  updateUIForLabels();
}

/**
 * Open label manager modal
 */
function openLabelManager() {
  // Store original state for cancel functionality
  originalLabels = JSON.parse(JSON.stringify(currentLabels));
  hasUnsavedChanges = false;
  refreshLabelTable();
  labelManagerModal.style.display = 'block';
}

/**
 * Close label manager modal
 */
export function closeLabelManager() {
  if (hasUnsavedChanges) {
    if (confirm('You have unsaved changes. Close without saving?')) {
      cancelChanges();
    } else {
      return;
    }
  }
  labelManagerModal.style.display = 'none';
  hideForm();
}

/**
 * Refresh the label table with current labels
 */
function refreshLabelTable() {
  labelTableBody.innerHTML = '';
  
  currentLabels.forEach((label, index) => {
    const row = document.createElement('tr');
    row.dataset.labelId = label.id;

    const isFirst = (index === 0);
    const isLast = (index === currentLabels.length - 1);
    
    // Get opacity value from label data
    const opacityPercent = Math.round((1 - label.opacity) * 100); // Umkehrung: 1 - opacity

    row.innerHTML = `
      <td class="layer-cell">
        <span class="label-drag-handle" title="Ziehen zum Verschieben">⋮⋮</span>
        <button class="layer-move-btn" data-id="${label.id}" data-direction="down" ${isFirst ? 'disabled' : ''} title="Layer nach vorne">▲</button>
        <button class="layer-move-btn" data-id="${label.id}" data-direction="up" ${isLast ? 'disabled' : ''} title="Layer nach hinten">▼</button>
      </td>
      <td>
        <input type="text" class="inline-edit" data-field="name" data-id="${label.id}" value="${label.name}" />
      </td>
      <td>
        <div class="color-cell">
          <input type="color" class="inline-edit" data-field="color" data-id="${label.id}" value="${label.color}" />
        </div>
      </td>
      <td>
        <input type="range" class="inline-edit opacity-slider" data-field="opacity" data-id="${label.id}"
               min="0" max="100" step="5" value="${opacityPercent}"
               title="Opacity: ${opacityPercent}%" />
        <span class="opacity-value">${opacityPercent}%</span>
      </td>
      <td>
        <input type="number" class="inline-edit stroke-width-input" data-field="strokeWidth" data-id="${label.id}"
               min="1" max="20" step="1" value="${label.strokeWidth || 2}" />
      </td>
      <td>
        <select class="inline-edit text-label-select" data-field="textLabel" data-id="${label.id}">
          ${textLabelOptions(textLabelModeFor(label))}
        </select>
      </td>
      <td style="text-align:center;"><input type="checkbox" class="inline-edit" data-field="rectangle" data-id="${label.id}" ${label.tools.rectangle ? 'checked' : ''}></td>
      <td style="text-align:center;"><input type="checkbox" class="inline-edit" data-field="polygon" data-id="${label.id}" ${label.tools.polygon ? 'checked' : ''}></td>
      <td style="text-align:center;"><input type="checkbox" class="inline-edit" data-field="line" data-id="${label.id}" ${label.tools.line ? 'checked' : ''}></td>
      <td>
        <button class="copy-label-btn" data-id="${label.id}" title="Label kopieren">⧉</button>
        <button class="delete-label-btn" data-id="${label.id}" title="Label löschen">×</button>
      </td>
    `;
    
    labelTableBody.appendChild(row);
  });

  // Row interaction is handled via delegation on labelTableBody (see setupLabels)

  // Show/hide batch action buttons based on changes
  updateBatchActionVisibility();
}

/**
 * Handle inline editing changes
 */
function handleInlineEdit(event) {
  const input = event.target;
  const labelId = parseInt(input.dataset.id);
  const field = input.dataset.field;
  const value = input.type === 'checkbox' ? input.checked : input.value;
  
  // Find and update the label
  const label = currentLabels.find(l => l.id === labelId);
  if (!label) return;
  
  if (field === 'name') {
    label.name = value;
  } else if (field === 'color') {
    label.color = value;
  } else if (field === 'opacity') {
    // Convert percentage back to decimal (0-1 range), umgekehrt: 100% = 0.0, 0% = 1.0
    label.opacity = 1 - (parseInt(value) / 100);
    scheduleCanvasLabelUpdate();
  } else if (field === 'strokeWidth') {
    label.strokeWidth = Math.max(1, parseInt(value) || 1);
    scheduleCanvasLabelUpdate();
  } else if (field === 'textLabel') {
    label.textLabel = value;
    scheduleCanvasLabelUpdate();
  } else if (['rectangle', 'polygon', 'line'].includes(field)) {
    // Check if disabling a tool that's currently used by existing annotations
    if (!value) { // User is unchecking the tool
      const affectedAnnotations = getAnnotationsUsingLabelForTool(labelId, field);
      
      if (affectedAnnotations.length > 0) {
        input.checked = true; // Revert the change
        alert(`Cannot disable "${field}" for label "${label.name}" because ${affectedAnnotations.length} existing annotation(s) of this type exist. Please delete or change these annotations first:\n\n${getAnnotationSummary(affectedAnnotations)}`);
        return;
      }
    }
    
    label.tools[field] = value;

    // Jedes Zeichenwerkzeug braucht mindestens ein Label, sonst zeichnet es
    // Annotationen ohne Farbe/Namen
    if (!value && toolsWithoutLabel(currentLabels).includes(field)) {
      input.checked = true;
      label.tools[field] = true;
      alert(`"${label.name}" ist das letzte Label für das Werkzeug ${TOOL_NAMES[field]}. Jedes Werkzeug braucht mindestens ein Label.`);
      return;
    }

    // Validate: at least one tool must be selected
    if (!label.tools.rectangle && !label.tools.polygon && !label.tools.line) {
      input.checked = true;
      label.tools[field] = true;
      alert('At least one tool must be selected for each label.');
    }
  }
  
  hasUnsavedChanges = true;
  updateBatchActionVisibility();
}

/**
 * Show/hide batch action buttons
 */
function updateBatchActionVisibility() {
  const batchActions = document.querySelector('.label-batch-actions');
  if (hasUnsavedChanges) {
    batchActions.style.display = 'block';
  } else {
    batchActions.style.display = 'none';
  }
}

/**
 * Apply all changes
 */
function applyAllChanges() {
  // Validate all labels
  let isValid = true;
  currentLabels.forEach(label => {
    if (!label.name.trim()) {
      alert(`Label with ID ${label.id} must have a name.`);
      isValid = false;
    }
    if (!label.tools.rectangle && !label.tools.polygon && !label.tools.line) {
      alert(`Label "${label.name}" must have at least one tool selected.`);
      isValid = false;
    }
  });
  
  if (!isValid) return;

  // Deckt auch importierte Label-Sets ab, die an der Tabelle vorbeigehen
  const missing = toolsWithoutLabel(currentLabels);
  if (missing.length > 0) {
    alert(`Kein Label für: ${missing.map(t => TOOL_NAMES[t]).join(', ')}. Jedes Werkzeug braucht mindestens ein Label.`);
    return;
  }
  
  // Save to localStorage and update UI
  saveLabels();
  
  // Update canvas layer order with new label order
  updateCanvasLayerOrder();
  
  // Update original state and reset change tracking
  originalLabels = JSON.parse(JSON.stringify(currentLabels));
  hasUnsavedChanges = false;
  updateBatchActionVisibility();
  closeLabelManager();

  // Label-Definitionen sind Teil des Projekt-ZIPs → beforeunload-Warnung scharf
  window.planliMarkProjectDirty?.();
}

/**
 * Cancel all changes
 */
function cancelChanges() {
  // Restore original state
  currentLabels = JSON.parse(JSON.stringify(originalLabels));
  hasUnsavedChanges = false;
  refreshLabelTable();
  updateBatchActionVisibility();
  // Opacity/stroke were previewed live on the canvas → revert them too
  updateCanvasLabels();
}

/**
 * Show form to add a new label — inserts a row at the bottom of the table
 */
function showAddLabelForm() {
  if (document.getElementById('newLabelRow')) return; // already open

  const PALETTE = ['#e74c3c','#3498db','#2ecc71','#f39c12','#9b59b6','#1abc9c','#e67e22','#34495e'];
  const randomColor = PALETTE[Math.floor(Math.random() * PALETTE.length)];
  const defaultOpacity = 70;

  const tr = document.createElement('tr');
  tr.id = 'newLabelRow';
  tr.style.background = '#f0f7ff';
  tr.innerHTML = `
    <td></td>
    <td>
      <input type="text" class="inline-edit" id="newLabel-name" placeholder="Name…" style="width:100%;" />
    </td>
    <td>
      <div class="color-cell">
        <input type="color" class="inline-edit" id="newLabel-color" value="${randomColor}" />
      </div>
    </td>
    <td>
      <input type="range" class="inline-edit opacity-slider" id="newLabel-opacity"
             min="0" max="100" step="5" value="${defaultOpacity}" title="Opacity: ${defaultOpacity}%" />
      <span class="opacity-value" id="newLabel-opacity-val">${defaultOpacity}%</span>
    </td>
    <td>
      <input type="number" class="stroke-width-input" id="newLabel-stroke" min="1" max="20" step="1" value="2" />
    </td>
    <td>
      <select class="text-label-select" id="newLabel-textLabel">${textLabelOptions('full')}</select>
    </td>
    <td style="text-align:center;"><input type="checkbox" id="newLabel-rect" checked></td>
    <td style="text-align:center;"><input type="checkbox" id="newLabel-poly" checked></td>
    <td style="text-align:center;"><input type="checkbox" id="newLabel-line" checked></td>
    <td>
      <button class="save-label-btn" title="Speichern (Enter)">✓ Speichern</button>
      <button class="delete-label-btn" title="Abbrechen">×</button>
    </td>
  `;
  labelTableBody.appendChild(tr);

  // Slider, Speichern/Abbrechen und Enter laufen über die Delegation (setupLabels)

  tr.querySelector('#newLabel-name').focus();
}

/**
 * Save a new label from the inline table row
 */
function saveNewLabel() {
  const nameInput = document.getElementById('newLabel-name');
  const colorInput = document.getElementById('newLabel-color');
  const opacityInput = document.getElementById('newLabel-opacity');
  const strokeInput = document.getElementById('newLabel-stroke');
  const textLabelInput = document.getElementById('newLabel-textLabel');
  const rectInput = document.getElementById('newLabel-rect');
  const polyInput = document.getElementById('newLabel-poly');
  const lineInput = document.getElementById('newLabel-line');

  if (!nameInput) return;

  const name = nameInput.value.trim();
  const color = colorInput.value;
  const opacity = 1 - (parseInt(opacityInput.value) / 100);
  const strokeWidth = Math.max(1, parseInt(strokeInput.value) || 2);
  const tools = {
    rectangle: rectInput.checked,
    polygon: polyInput.checked,
    line: lineInput.checked
  };

  if (!name) {
    alert('Bitte einen Namen eingeben.');
    nameInput.focus();
    return;
  }

  if (!tools.rectangle && !tools.polygon && !tools.line) {
    alert('Bitte mindestens ein Werkzeug auswählen.');
    return;
  }

  const maxId = currentLabels.reduce((max, label) => Math.max(max, label.id), 0);
  const textLabel = textLabelModeFor({ textLabel: textLabelInput?.value });
  currentLabels.push({ id: maxId + 1, name, color, opacity, strokeWidth, textLabel, tools });

  hasUnsavedChanges = true;
  refreshLabelTable();
}

function textLabelOptions(selected) {
  return Object.entries(TEXT_LABEL_MODES).map(([value, text]) =>
    `<option value="${value}"${value === selected ? ' selected' : ''}>${text}</option>`).join('');
}

const TOOL_NAMES = { rectangle: 'Rechteck', polygon: 'Polygon', line: 'Linie' };

/**
 * Zeichenwerkzeuge, für die in `labels` kein Label aktiviert ist
 */
function toolsWithoutLabel(labels) {
  return Object.keys(TOOL_NAMES).filter(tool => !labels.some(l => l.tools[tool]));
}

/**
 * Delete a label
 */
function deleteLabel(labelId) {
  if (currentLabels.length <= 1) {
    alert('At least one label must remain.');
    return;
  }
  
  const label = currentLabels.find(l => l.id === labelId);
  const labelName = label ? label.name : `ID ${labelId}`;
  
  // Check if label is used by existing annotations
  const affectedAnnotations = getAnnotationsUsingLabel(labelId);
  
  if (affectedAnnotations.length > 0) {
    alert(`Cannot delete label "${labelName}" because ${affectedAnnotations.length} existing annotation(s) use this label. Please delete or change these annotations first:\n\n${getAnnotationSummary(affectedAnnotations)}`);
    return;
  }
  
  const remaining = currentLabels.filter(l => l.id !== labelId);
  const orphaned = toolsWithoutLabel(remaining).filter(t => label && label.tools[t]);
  if (orphaned.length > 0) {
    alert(`"${labelName}" ist das letzte Label für: ${orphaned.map(t => TOOL_NAMES[t]).join(', ')}. Jedes Werkzeug braucht mindestens ein Label.`);
    return;
  }

  if (confirm(`Are you sure you want to delete label "${labelName}"?`)) {
    currentLabels = currentLabels.filter(label => label.id !== labelId);
    hasUnsavedChanges = true;
    refreshLabelTable();
  }
}

/**
 * Duplicate a label and insert it directly below the original
 */
function copyLabel(labelId) {
  const index = currentLabels.findIndex(l => l.id === labelId);
  if (index === -1) return;

  const original = currentLabels[index];
  const maxId = currentLabels.reduce((max, l) => Math.max(max, l.id), 0);
  // Alle Felder übernehmen (auch künftige Label-Properties), nur id/Name neu
  const copy = {
    ...original,
    id: maxId + 1,
    name: original.name + ' (Kopie)',
    strokeWidth: original.strokeWidth || 2,
    tools: { ...original.tools }
  };

  currentLabels.splice(index + 1, 0, copy);
  hasUnsavedChanges = true;
  refreshLabelTable();
}

/**
 * Move a label up or down in the layer order
 */
function moveLabelLayer(labelId, direction) {
  const currentIndex = currentLabels.findIndex(label => label.id === labelId);
  
  if (currentIndex === -1) return;
  
  let newIndex;
  if (direction === 'up') {
    // Move up in display (towards end of array) = higher layer priority (more in front)
    newIndex = Math.min(currentIndex + 1, currentLabels.length - 1);
  } else if (direction === 'down') {
    // Move down in display (towards start of array) = lower layer priority (more in back)  
    newIndex = Math.max(currentIndex - 1, 0);
  } else {
    return;
  }
  
  moveLabelToIndex(labelId, newIndex);
}

/**
 * Move a label to position newIndex in the layer order (Pfeile und Drag & Drop)
 */
function moveLabelToIndex(labelId, newIndex) {
  const currentIndex = currentLabels.findIndex(label => label.id === labelId);
  if (currentIndex === -1 || newIndex === currentIndex) return;
  if (newIndex < 0 || newIndex >= currentLabels.length) return;

  // Move the label in the array
  const label = currentLabels.splice(currentIndex, 1)[0];
  currentLabels.splice(newIndex, 0, label);
  
  hasUnsavedChanges = true;
  refreshLabelTable();
  
  // Update canvas layers immediately
  updateCanvasLayerOrder();
}

/**
 * Update canvas layer order based on current label order
 */
function updateCanvasLayerOrder() {
  const canvas = typeof window.getCanvas === 'function' ? window.getCanvas() : null;
  
  if (canvas) {
    sortCanvasObjectsByLabelOrder(canvas);
  }
  
  // Also update all pages in pageCanvasData if available
  const pageCanvasData = typeof window.getPageCanvasData === 'function' ? window.getPageCanvasData() : null;
  
  if (pageCanvasData) {
    for (const pageNum in pageCanvasData) {
      const pageData = pageCanvasData[pageNum];
      if (pageData && pageData.canvas_annotations) {
        // Sort the stored annotations by label order
        pageData.canvas_annotations.sort((a, b) => {
          const labelIdA = a.labelId || a.objectLabel || 999;
          const labelIdB = b.labelId || b.objectLabel || 999;
          
          const indexA = currentLabels.findIndex(label => label.id === labelIdA);
          const indexB = currentLabels.findIndex(label => label.id === labelIdB);
          
          // UMGEKEHRTE Logik: Lower table index = higher layer (front), higher table index = lower layer (behind)
          return indexB - indexA;
        });
      }
    }
  }
}

/**
 * Sort canvas objects by label order.
 * Layer groups (back→front): backgrounds → annotations → dimensions/textNotes → textLabels → legend.
 * Within annotations: higher currentLabels index = more behind; lower index = more in front.
 * Operates directly on canvas._objects to avoid firing object:removed/added events.
 */
function sortCanvasObjectsByLabelOrder(canvas) {
  if (!canvas) return;

  const layerRank = obj => {
    if (obj.objectType === 'legend')    return 4;   // on-plan legend above everything
    if (obj.objectType === 'textLabel') return 3;   // always front
    if (obj.objectType === 'dimension') return 2;   // helper lines above annotations
    if (obj.objectType === 'textNote')  return 2;   // text notes above annotations too
    if (obj.objectType === 'annotation') return 1;   // middle
    return 0;                                         // background / other → back
  };

  canvas._objects.sort((a, b) => {
    const ra = layerRank(a);
    const rb = layerRank(b);
    if (ra !== rb) return ra - rb;

    // Both annotations: lower currentLabels index → front (later in _objects)
    if (ra === 1) {
      const idA = a.labelId || a.objectLabel || 999;
      const idB = b.labelId || b.objectLabel || 999;
      const ia = currentLabels.findIndex(l => l.id === idA);
      const ib = currentLabels.findIndex(l => l.id === idB);
      const fa = ia === -1 ? 999 : ia;
      const fb = ib === -1 ? 999 : ib;
      return fb - fa; // higher index first → lower index last (front)
    }
    return 0;
  });

  canvas.requestRenderAll();
}

/**
 * Hide/remove the new-label row
 */
function hideForm() {
  const row = document.getElementById('newLabelRow');
  if (row) row.remove();
}

/**
 * Save labels to localStorage and update UI
 */
export function saveLabels() {
  localStorage.setItem('unifiedLabels', JSON.stringify(currentLabels));

  updateUIForLabels();
  
  // Update existing canvas annotations with new label information
  updateCanvasLabels();
}

// Live preview from the Label-Manager: the slider fires 'input' on every step,
// so coalesce to at most one canvas update per frame.
let canvasLabelUpdatePending = false;
function scheduleCanvasLabelUpdate() {
  if (canvasLabelUpdatePending) return;
  canvasLabelUpdatePending = true;
  requestAnimationFrame(() => {
    canvasLabelUpdatePending = false;
    updateCanvasLabels();
  });
}

/**
 * Update existing canvas annotations with new label information
 */
function updateCanvasLabels() {
  // Update current canvas if available
  const canvas = typeof window.getCanvas === 'function' ? window.getCanvas() : null;
  
  if (canvas) {
    updateCanvasAnnotations(canvas);
    
    // Results table (label names) and summary/legend (label colours), once
    if (typeof window.updateResultsTable === 'function') {
      window.updateResultsTable();
    }
    if (typeof window.updateSummary === 'function') {
      window.updateSummary();
    }
  }
  
  // Update all pages in pageCanvasData if available
  const pageCanvasData = typeof window.getPageCanvasData === 'function' ? window.getPageCanvasData() : null;
  
  if (pageCanvasData) {
    for (const pageNum in pageCanvasData) {
      const pageData = pageCanvasData[pageNum];
      if (pageData && pageData.canvas_annotations) {
        // Update each annotation in the stored page data
        pageData.canvas_annotations.forEach(annotation => {
          const labelId = annotation.labelId || annotation.objectLabel;
          if (!labelId) return;
          
          // Find the current label
          const label = getLabelById(labelId);
          if (!label) return;
          
          applyLabelStyleToSpec(annotation, label);
        });

        // Text-Labels der nicht geöffneten Seiten mitziehen: Sie liegen mit ihrer
        // alten Farbe in canvas_text_labels und würden beim Seitenwechsel (und im
        // PDF-Export) sonst unverändert wiederhergestellt.
        const annotationById = new Map(pageData.canvas_annotations
          .filter(a => a.id != null && a.stroke)
          .map(a => [a.id, a]));
        (pageData.canvas_text_labels || []).forEach(tl => {
          const annotation = annotationById.get(tl.linkedAnnotationId);
          if (annotation) Object.assign(tl, textLabelColors(annotation));
        });
      }
    }
  }
}

/**
 * Helper function to update annotations on a specific canvas
 */
function updateCanvasAnnotations(canvas) {
  // Get all annotation objects from canvas
  const annotations = canvas.getObjects().filter(obj => obj.objectType === 'annotation');
  
  // Update each annotation with current label information
  annotations.forEach(annotation => {
    const labelId = annotation.labelId || annotation.objectLabel;
    if (!labelId) return;
    
    // Find the current label
    const label = getLabelById(labelId);
    if (!label) return;
    
    applyLabelStyle(annotation, label);
  });
  
  // Recreate all text labels to ensure they use updated colors
  initializeCanvasTextLabels(canvas);
}

/**
 * Sync the text labels on the canvas with their annotations' colours.
 *
 * Updates the existing labels in place instead of recreating them: until
 * 19.10.2026 every label was removed (one full render each, renderOnAddRemove)
 * and recreated via createSingleTextLabel without batch — each call sorted all
 * objects, rendered synchronously and rebuilt the results table + legend. That
 * ran on every opacity-slider step, O(N²) in the number of annotations. In
 * place also keeps labels the user moved where they are (like a project load).
 * Annotations without a label get one (batch), orphaned labels are removed.
 */
function initializeCanvasTextLabels(canvas) {
  if (!canvas) return;

  const objects = canvas.getObjects();
  const annotationsById = new Map();
  objects.forEach(obj => {
    if (obj.objectType === 'annotation' && obj.id != null) annotationsById.set(obj.id, obj);
  });

  const linkedIds = new Set();
  const orphans = [];
  objects.forEach(tl => {
    if (tl.objectType !== 'textLabel') return;
    const annotation = annotationsById.get(tl.linkedAnnotationId);
    // Keine Annotation mehr oder Beschriftung im Label-Manager ausgeschaltet → weg
    const text = annotation ? textLabelContentFor(annotation) : null;
    if (text == null) { orphans.push(tl); return; }
    linkedIds.add(tl.linkedAnnotationId);
    tl.set({ text, ...textLabelColors(annotation) });
  });

  const prevRenderOnAddRemove = canvas.renderOnAddRemove;
  canvas.renderOnAddRemove = false;
  orphans.forEach(tl => canvas.remove(tl));
  let created = false;
  if (typeof window.createSingleTextLabel === 'function') {
    objects.forEach(obj => {
      if (obj.objectType !== 'annotation' || (obj.id != null && linkedIds.has(obj.id))) return;
      if (obj.labelText != null && textLabelContentFor(obj) == null) return;   // Beschriftung aus
      window.createSingleTextLabel(obj, { batch: true });
      created = true;
    });
  }
  canvas.renderOnAddRemove = prevRenderOnAddRemove;

  if (created) applyLayerOrdering();   // new labels in front of the annotations
  canvas.requestRenderAll();
}

/**
 * Label color ('#rrggbb') + fill alpha → '#rrggbbaa' fill string.
 * `opacity` is the label's fill alpha (0–1) managed in the Label-Manager;
 * labels without one fall back to the classic '20' hex alpha (≈ 12.5 %).
 * Shared with main.js so canvas drawing and label updates write the same format.
 */
export function getLabelColorWithOpacity(color, opacity) {
  const alpha = (typeof opacity === 'number') ? Math.min(1, Math.max(0, opacity)) : 0x20 / 255;
  return color + Math.round(alpha * 255).toString(16).padStart(2, '0');
}

/**
 * Einzige Quelle dafür, welche Label-Eigenschaften auf einer Annotation landen
 * (Zeichnen, KI-Ergebnis, Typwechsel, Label-Manager). Neue darstellungsrelevante
 * Label-Properties NUR hier ergänzen — bis 22.10.2026 war das an ~10 Stellen von
 * Hand nachgebaut, und der Typwechsel übernahm die Strichbreite nicht.
 */
/**
 * Inhalt des Text-Labels an einer Annotation, pro Label im Label-Manager wählbar
 * (Feld `textLabel`; fehlt es — alte Labels, alte .planli —, gilt 'full').
 */
export const TEXT_LABEL_MODES = {
  full:   'Nr. + Wert',
  number: 'Nur Nr.',
  value:  'Nur Wert',
  off:    'Aus',
};

export function textLabelModeFor(label) {
  return TEXT_LABEL_MODES[label?.textLabel] ? label.textLabel : 'full';
}

/**
 * Angezeigter Text aus dem vollen `labelText` ("<nr>\n<wert> <einheit>") der
 * Annotation; null = kein Label. `labelText` selbst bleibt immer vollständig —
 * Tabelle und PDF-Legende lesen den Messwert daraus. Canvas und PDF-Export
 * benutzen beide diese Funktion.
 */
export function textLabelContent(labelText, mode = 'full') {
  if (mode === 'off' || labelText == null) return mode === 'off' ? null : labelText;
  const [number, value] = String(labelText).split('\n');
  if (mode === 'number') return number;
  if (mode === 'value') return value || number;   // ohne Messwert bleibt die Nr.
  return labelText;
}

/**
 * Hintergrund der Text-Labels: Label-Farbe, leicht transparent, damit man beim
 * Platzieren sieht, was darunter liegt (Text bleibt deckend). Canvas und
 * PDF-Export benutzen dieselbe Deckkraft.
 */
export const TEXT_LABEL_BG_ALPHA = 0.75;

export function textLabelBackground(color) {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color || '');
  if (!m) return color;
  const hex = m[1].length === 3 ? m[1].replace(/./g, c => c + c) : m[1];
  const [r, g, b] = [0, 2, 4].map(i => parseInt(hex.slice(i, i + 2), 16));
  return `rgba(${r}, ${g}, ${b}, ${TEXT_LABEL_BG_ALPHA})`;
}

/** Anzeige-Text für eine Annotation (Fabric-Objekt oder serialisiert). */
export function textLabelContentFor(annotation, label = getLabelById(annotation?.labelId || annotation?.objectLabel)) {
  return textLabelContent(annotation?.labelText, textLabelModeFor(label));
}

/**
 * Einzige Quelle für das Aussehen der Text-Labels auf dem Canvas — Erzeugen,
 * Nachführen, Laden, Grössenregler und Label-Manager benutzen sie (bis 24.10.2026
 * an sechs Stellen von Hand nachgebaut). Neue Darstellungs-Eigenschaften nur hier.
 *
 * TEXT_LABEL_BASE = was nie wechselt, textLabelSize = Grösse (A4-Basis × Faktor
 * aus Seitengrösse und Regler), textLabelColors = Farben, die der verknüpften
 * Annotation folgen. Der PDF-Export rechnet in eigenen Einheiten, nimmt die
 * Farben aber ebenso von der Annotation.
 */
export const TEXT_LABEL_BASE = {
  objectType: 'textLabel',
  fontFamily: 'Arial',   // sonst fällt Fabric auf Times New Roman (Serif) zurück
  fontWeight: 'bold',
  textAlign: 'center',
  originX: 'center',
  originY: 'center',
  selectable: false,
  evented: false,
};

export function textLabelSize(fontScale) {
  return { fontSize: 14 * fontScale, padding: 4 * fontScale };
}

export function textLabelColors(annotation) {
  const color = annotation?.stroke || annotation?.fill || '#000000';
  return { backgroundColor: textLabelBackground(color), fill: contrastTextColor(color) };
}

/** Lesbare Schriftfarbe auf einer Label-Farbe (gleiche Helligkeitsgrenze wie der PDF-Export). */
export function contrastTextColor(hex) {
  return isLightColor(hex) ? '#222222' : 'white';
}

/**
 * Inhalt + Farben + Grösse eines Text-Labels für diese Annotation (ohne Position);
 * null = Beschriftung für ihr Label ausgeschaltet.
 */
export function textLabelStyleFor(annotation, fontScale) {
  const text = textLabelContentFor(annotation);
  if (text == null) return null;
  return { text, ...textLabelColors(annotation), ...textLabelSize(fontScale) };
}

export function labelStyleFor(label, annotationType) {
  const isLine = annotationType === 'line';
  return {
    stroke: label.color,
    fill: isLine ? '' : getLabelColorWithOpacity(label.color, label.opacity),
    strokeWidth: label.strokeWidth || 2
  };
}

/**
 * Label-Darstellung auf ein Fabric-Objekt anwenden. Fabric versteht left/top als
 * Aussenkante inklusive Strich — eine andere Strichbreite verschöbe die sichtbare
 * Form um die halbe Differenz, deshalb bleibt die Mitte fest.
 *
 * Läuft gerade eine temporäre Strich-Verstärkung (Hover-Hervorhebung aus der
 * Tabelle, Eckpunkt-Modus — beide merken sich `_origStrokeWidth`), wird nur der
 * gemerkte Wert ersetzt; das Zurücksetzen landet dann auf der neuen Breite.
 */
export function applyLabelStyle(obj, label) {
  const style = labelStyleFor(label, obj.annotationType);
  if (obj._origStrokeWidth != null) {
    obj._origStrokeWidth = style.strokeWidth;
    delete style.strokeWidth;
  }
  const center = obj.getCenterPoint();
  obj.set(style);
  obj.setPositionByOrigin(center, 'center', 'center');
  obj.setCoords();
}

/**
 * Wie applyLabelStyle, aber für eine serialisierte Annotation (pageCanvasData
 * der nicht geöffneten Seiten): left/top um die halbe Strichdifferenz entlang der
 * (ggf. gedrehten) Objektachsen zurücknehmen, damit die Mitte fest bleibt.
 */
export function applyLabelStyleToSpec(spec, label) {
  const style = labelStyleFor(label, spec.annotationType);
  const oldWidth = spec.strokeWidth ?? style.strokeWidth;
  const half = (style.strokeWidth - oldWidth) / 2;
  if (half && (spec.originX ?? 'left') === 'left' && (spec.originY ?? 'top') === 'top'
      && typeof spec.left === 'number' && typeof spec.top === 'number') {
    const a = (spec.angle || 0) * Math.PI / 180;
    const cos = Math.cos(a), sin = Math.sin(a);
    spec.left -= half * cos - half * sin;
    spec.top -= half * sin + half * cos;
  }
  Object.assign(spec, style);
}

/**
 * Import labels from a JSON file
 */
function importLabels() {
  if (hasUnsavedChanges) {
    if (!confirm('You have unsaved changes. Import will discard them. Continue?')) {
      return;
    }
  }
  
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.json';
  
  input.addEventListener('change', function(event) {
    const file = event.target.files[0];
    if (!file) return;
    
    const reader = new FileReader();
    reader.onload = function(e) {
      try {
        const importedLabels = JSON.parse(e.target.result);
        
        // Validate unified format
        if (!Array.isArray(importedLabels) || 
            !importedLabels.every(l => l.id && l.name && l.color && l.tools &&
                                  typeof l.tools.rectangle === 'boolean' &&
                                  typeof l.tools.polygon === 'boolean' &&
                                  typeof l.tools.line === 'boolean')) {
          throw new Error('Invalid unified label format');
        }
        
        currentLabels = importedLabels;
        hasUnsavedChanges = true;
        refreshLabelTable();
        
        alert('Labels imported successfully! Click "Apply Changes" to save.');
      } catch (error) {
        alert('Error importing labels: ' + error.message);
      }
    };
    
    reader.readAsText(file);
  });
  
  input.click();
}

/**
 * Export labels to a JSON file
 */
function exportLabels() {
  const dataStr = "data:text/json;charset=utf-8," + encodeURIComponent(JSON.stringify(currentLabels, null, 2));
  const downloadAnchorNode = document.createElement('a');
  downloadAnchorNode.setAttribute("href", dataStr);
  downloadAnchorNode.setAttribute("download", "planli_labels.json");
  document.body.appendChild(downloadAnchorNode);
  downloadAnchorNode.click();
  downloadAnchorNode.remove();
}

/**
 * Get all annotations using a specific label ID
 */
function getAnnotationsUsingLabel(labelId) {
  const allAnnotations = [];
  
  // Check current canvas if available
  const canvas = typeof window.getCanvas === 'function' ? window.getCanvas() : null;
  
  if (canvas) {
    const allCanvasObjects = canvas.getObjects();
    const annotationObjects = allCanvasObjects.filter(obj => obj.objectType === 'annotation');
    const currentAnnotations = annotationObjects.filter(ann => ann.labelId === labelId || ann.objectLabel === labelId);
    
    allAnnotations.push(...currentAnnotations.map(ann => ({
      ...ann,
      page: 'current'
    })));
  }
  
  // Check all pages in pageCanvasData if available
  const pageCanvasData = typeof window.getPageCanvasData === 'function' ? window.getPageCanvasData() : null;
  
  if (pageCanvasData) {
    for (const pageNum in pageCanvasData) {
      const pageData = pageCanvasData[pageNum];
      if (pageData && pageData.canvas_annotations) {
        const pageAnnotations = pageData.canvas_annotations
          .filter(ann => ann.labelId === labelId || ann.objectLabel === labelId);
        
        allAnnotations.push(...pageAnnotations.map(ann => ({
          ...ann,
          page: pageNum
        })));
      }
    }
  }
  
  return allAnnotations;
}

/**
 * Get annotations using a specific label ID for a specific tool type
 */
function getAnnotationsUsingLabelForTool(labelId, toolType) {
  const allAnnotations = getAnnotationsUsingLabel(labelId);
  
  // Filter by tool type
  const toolTypeMapping = {
    'rectangle': ['rect', 'rectangle'],
    'polygon': ['polygon'],
    'line': ['polyline', 'line']
  };
  
  const validTypes = toolTypeMapping[toolType] || [];
  
  return allAnnotations.filter(ann => 
    validTypes.includes(ann.type) || 
    validTypes.includes(ann.annotationType)
  );
}

/**
 * Generate a summary of affected annotations for user display
 */
function getAnnotationSummary(annotations) {
  const summary = [];
  const groupedByPage = {};
  
  // Group by page
  annotations.forEach(ann => {
    const page = ann.page || 'unknown';
    if (!groupedByPage[page]) {
      groupedByPage[page] = [];
    }
    groupedByPage[page].push(ann);
  });
  
  // Create summary
  for (const page in groupedByPage) {
    const pageAnnotations = groupedByPage[page];
    const typeCount = {};
    
    pageAnnotations.forEach(ann => {
      const type = ann.annotationType || ann.type || 'unknown';
      typeCount[type] = (typeCount[type] || 0) + 1;
    });
    
    const typeSummary = Object.entries(typeCount)
      .map(([type, count]) => `${count} ${type}(s)`)
      .join(', ');
    
    const pageLabel = page === 'current' ? 'Current page' : `Page ${page}`;
    summary.push(`• ${pageLabel}: ${typeSummary}`);
  }
  
  return summary.join('\n');
}

/**
 * Update UI elements based on current labels
 */
export function updateUIForLabels() {
  // universalLabelSelect = area-label dropdown in the editor,
  // aiLabelSelect = AI target-label select ("Erkennen als" in Analyse-Einstellungen)
  for (const selectId of ['universalLabelSelect', 'aiLabelSelect']) {
    const select = document.getElementById(selectId);
    if (!select) continue;

    const selectedValue = select.value;

    select.innerHTML = '';
    getLabelsForTool('rectangle').forEach(label => {
      const option = document.createElement('option');
      option.value = label.id;
      option.textContent = label.name;
      select.appendChild(option);
    });

    if (selectedValue && select.querySelector(`option[value="${selectedValue}"]`)) {
      select.value = selectedValue;
    }
  }
}

/**
 * Get labels filtered by tool type
 */
export function getLabelsForTool(toolType) {
  return currentLabels.filter(label => label.tools[toolType] === true);
}

/**
 * Get all labels
 */
export function getAllLabels() {
  return currentLabels;
}

/**
 * Find a label by ID
 */
export function getLabelById(id) {
  return currentLabels.find(label => label.id === id) || null;
}

/**
 * Set the current labels
 */
export function setCurrentLabels(labels) {
  currentLabels = labels;
  saveLabels();   // persists + refreshes UI + canvas annotations
}

/**
 * Get current labels for rectangles/polygons
 */
export function getCurrentLabels() {
  return getLabelsForTool('rectangle');
}

/**
 * Get current labels for lines
 */
export function getCurrentLineLabels() {
  return getLabelsForTool('line');
}

/**
 * Apply layer ordering to current canvas (can be called from other modules)
 */
export function applyLayerOrdering() {
  updateCanvasLayerOrder();
}


