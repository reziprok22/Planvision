/**
 * legend.js – Inhalt und Layout der Legende (Zusammenfassung pro Label).
 *
 * Einzige Quelle für die Ergebnis-Zusammenfassung, die Legende auf dem Canvas
 * (main.js) und die Legende im PDF-Export (pdf-export-client.js). Bis 24.10.2026
 * hatte der Export eine eigene Kopie von Zählung, Sortierung und Layout — mit
 * anderen Rückfall-Namen und -Farben für gelöschte Labels.
 *
 * Hier wird nur gerechnet, nicht gezeichnet: Canvas (Fabric) und PDF (pdf-lib)
 * messen Texte unterschiedlich und zeichnen in eigenen Einheiten.
 */

import { getLabelById } from './labels.js';

/** Messwert aus dem gespeicherten labelText ("<nr>\n<wert> m²|m"); null = keiner. */
export function measurementFromLabelText(labelText) {
  const m = typeof labelText === 'string' ? labelText.split('\n')[1]?.match(/^\s*([\d.]+)\s+(m²|m)\s*$/) : null;
  return m ? { value: parseFloat(m[1]), unit: m[2] } : null;
}

/**
 * Zeilen der Zusammenfassung: pro Label UND Einheit eine — ein Label kann
 * zugleich Flächen- und Linien-Werkzeug sein, m² und m dürfen nie in einer Summe
 * landen. Zeilen desselben Labels bleiben zusammen (Reihenfolge des ersten
 * Auftretens), Fläche vor Länge.
 *
 * @param annotations  Fabric-Objekte oder serialisierte Annotationen
 * @param measure      annotation → { value, unit } | null
 * @returns [{ key, name, count, area, color, unit }]
 */
export function summarizeByLabel(annotations, measure) {
  const items = new Map();
  for (const annotation of annotations) {
    if (annotation.objectType !== 'annotation') continue;
    const label    = getLabelById(annotation.labelId || annotation.objectLabel || 1);
    const name     = label?.name || 'Unknown';
    const measured = measure(annotation);
    const isLine   = annotation.annotationType === 'line' || (annotation.type || '').toLowerCase() === 'polyline';
    const unit     = measured?.unit || (isLine ? 'm' : 'm²');
    const key      = `${name}\u0000${unit}`;
    if (!items.has(key)) {
      // Farbe wie gezeichnet: die der Annotation (bleibt auch, wenn das Label weg ist)
      items.set(key, { key, name, count: 0, area: 0, color: annotation.stroke || label?.color || '#808080', unit });
    }
    const item = items.get(key);
    item.count++;
    if (measured) item.area += measured.value;
  }

  const list = [...items.values()];
  const firstSeen = new Map();
  list.forEach((it, i) => { if (!firstSeen.has(it.name)) firstSeen.set(it.name, i); });
  return list
    .map((it, i) => ({ it, i }))
    .sort((a, b) => (firstSeen.get(a.it.name) - firstSeen.get(b.it.name))
      || ((a.it.unit === 'm') - (b.it.unit === 'm'))
      || (a.i - b.i))
    .map(({ it }) => it);
}

// Basiswerte für A4 — skaliert mit dem Seitengrössen-Faktor (autoFontScale)
const LEGEND_STYLE = { font: 14, titleFont: 15, rowH: 24, pad: 14, swatch: 14, gap: 8, colGap: 18, titleGap: 10 };

/** Masse der Legende in der Einheit des Aufrufers (Canvas: Bild-px, PDF: Punkte). */
export function legendStyle(scale) {
  return Object.fromEntries(Object.entries(LEGEND_STYLE).map(([key, v]) => [key, v * scale]));
}

export const LEGEND_TITLE = 'Legende';
export const LEGEND_EMPTY = 'Keine Objekte';

/** Texte der Tabellenzellen: Name | Anzahl | Summe. */
export function legendCells(items) {
  return items.map(it => ({ name: it.name, count: String(it.count), area: `${it.area.toFixed(2)} ${it.unit}` }));
}

/**
 * Positionen der Legende relativ zu ihrer linken oberen Ecke, in derselben
 * Einheit wie die Breiten. `widths` = gemessene Textbreiten:
 * { title, empty (0 wenn Zeilen da sind), names[], counts[], areas[] }.
 * Ohne Zeilen steht „Keine Objekte“ in der Namensspalte.
 */
export function legendLayout(widths, scale) {
  const S = legendStyle(scale);
  const rows = widths.names.length;
  const nameW  = Math.max(widths.empty || 0, ...widths.names, 0);
  const countW = Math.max(...widths.counts, 0);
  const areaW  = Math.max(...widths.areas, 0);

  const nameX      = S.pad + S.swatch + S.gap;
  const countRight = nameX + nameW + (rows ? S.colGap + countW : 0);
  const areaRight  = countRight + (rows ? S.colGap + areaW : 0);
  const rowsTop    = S.pad + S.titleFont + S.titleGap;

  return {
    S,
    nameX, countRight, areaRight, rowsTop,
    boxW: Math.max(areaRight + S.pad, S.pad * 2 + widths.title),
    boxH: rowsTop + S.pad + Math.max(rows, 1) * S.rowH,
    /** Oberkante der Zeile i und ihres Farbfelds. */
    rowY:    i => rowsTop + i * S.rowH,
    swatchY: i => rowsTop + i * S.rowH + (S.font - S.swatch) / 2 + 2 * scale,
  };
}
