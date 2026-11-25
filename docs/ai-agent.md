# AI-Agent für Planli — Konzeptskizze (25.10.2026)

Idee: Ein LLM bedient Planli über Tools und erledigt Aufträge wie „berechne die Energiebezugsfläche nach Norm“: Flächen einzeichnen, Regelwerk anwenden, Rückfragen stellen, Herleitung liefern. Der Mensch prüft und übernimmt im Editor. **Noch nichts gebaut.**

## Grundgedanke: hybrid

| Aufgabe | Wer |
|---|---|
| Geometrie (Räume, Wände, Aussenkanten) | Spezialmodelle (wie die Fenstererkennung), Vektordaten/Text aus dem PDF, Bildverarbeitung („Zauberstab“), Snapping |
| Semantik und Regeln (was zählt, warum) | LLM |
| Entscheidung und Verantwortung | Mensch, im Editor |

Multimodale LLMs verstehen, *was* auf einem Plan ist, liegen aber bei *exakten Koordinaten* oft daneben. Deshalb zeichnet das LLM nicht selbst genau, sondern ruft Werkzeuge auf. Planlis Stärke gegenüber einer Blackbox: jede Fläche sichtbar, eingefärbt, editierbar, mit Begründung nachvollziehbar.

## Architektur

```
Browser (Planli-Editor)              Django                      LLM-API
  Chat-Panel  ── Auftrag ─────────▶  /agent/run  ── Messages ──▶  Claude
  Tool-Executor ◀── tool_call ─────  (Loop, Key)  ◀─ tool_use ──
  (ruft main.js-Funktionen) ─ Ergebnis ─▶         ── tool_result ▶
```

- **Agent-Loop auf dem Server** (API-Key geheim, Kosten/Limits pro Konto, analog Read-Only-Gate), **Tools im Browser** gegen dieselben Funktionen wie der User: Snapping, `labelStyleFor()`, `measureAnnotation()`, Undo, Speichern — kein Nachbau in Python.
- Der User sieht live, was der Agent tut.
- **Koordinaten für den Agenten in Plan-Metern**, nicht Pixeln; die Tool-Schicht rechnet über `pixelToMeter` um.

## Tools

### A. Lesen
| Tool | Liefert |
|---|---|
| `get_project()` | Seiten (id, Name, Massstab, Format mm, Drehung, Anzahl Annotationen) |
| `list_labels()` | id, Name, Farbe, erlaubte Werkzeuge |
| `list_annotations(page, label?)` | id, Typ, Label, Punkte in m, Fläche/Länge, Herkunft |
| `get_page_image(page, region?, max_px)` | Bildausschnitt **mit eingezeichnetem Meter-Raster** und den bestehenden Annotationen samt ids (Modelle schätzen Positionen mit beschrifteten Achsen viel besser) |
| `get_page_text(page, region?)` | Vektortext mit Bounding-Box in m — serverseitig `pdftotext -bbox-layout` auf `sources/<n>.pdf`, Seitendrehung umrechnen. Gleicher Baustein wie Backlog „Seitentitel und Massstab aus dem Plankopf“ |

### B. Spezialisten (Geometrie)
| Tool | Stand |
|---|---|
| `detect_windows(page, label)` | existiert, nur als Tool verpacken |
| `region_from_point(page, x, y, gap_m=1.0)` | **Zauberstab** — siehe unten |
| `detect_outline(page)` | Geschoss-Aussenkontur (Wand-Aussenkante), später, evtl. ML |
| `detect_rooms(page)` | Raumsegmentierung, später ML |

#### Zauberstab `region_from_point` (Schlüssel für den Prototyp)
- Flood-Fill ab einem Punkt auf dem Seitenrender, begrenzt durch Wände/Linien; Türöffnungen vorher per **morphologischem Schliessen** bis `gap_m` (Türbreite) zumachen; Kontur → vereinfachtes Polygon (z.B. OpenCV `findContours` + `approxPolyDP`, Ecken anschliessend snappen)
- Klassische Bildverarbeitung, kein ML nötig
- Ablauf mit Raumstempeln: `get_page_text` findet „Technik 12.4 m²“ bei (8.2, 3.1) → `region_from_point(8.2, 3.1)` → Raumpolygon → **gemessene Fläche gegen die Stempelfläche vergleichen** = eingebaute Plausibilitätsprüfung
- Auch ohne Agent als normales Werkzeug für den User nützlich (Klick in Raum → Polygon)
- Offene Punkte: Schraffuren/Möblierung/Bemassung im Raum stören den Fill (Vorfilter, Linien-Dicke), Raster vs. Vektorlinien aus dem PDF, gedrehte Seiten
- Liefert **Netto**-Raumflächen (Innenmass); EBF ist Aussenmass → dafür Kontur bzw. Wandanteile separat

### C. Schreiben
```json
{
  "name": "create_polygon",
  "input_schema": {
    "page": "string",
    "points_m": [[0.0, 0.0], [12.4, 0.0], "..."],
    "label": "string (Name oder id)",
    "reason": "string — Begründung, erscheint im Editor",
    "rule_ref": "string — z.B. 'EBF-Regel 3: unbeheizte Räume'",
    "confidence": "low | medium | high"
  }
}
```
Weitere: `create_rectangle`, `create_line`, `update_annotation(id, points_m?, label?)`, `delete_annotation(id)`, `create_label(name, color, tools)`, `set_page_scale`, `set_page_name`, evtl. `polygon_difference` / `polygon_union`.

### D. Rechnen
`summarize(page?, label?)` über `summarizeByLabel()` (`legend.js`), `measure(ids)`. **Das LLM rechnet nie selbst Flächen aus.**

### E. Interaktion
- `ask_user(question, options?, highlight_ids?, region?)` — Frage im Chat, betroffene Objekte auf dem Plan hervorgehoben (Hover-Schimmer)
- `report(markdown)` — Herleitung, evtl. als Textfeld oder im PDF-Bericht

## Herkunft und Prüfung

Neue Felder auf Annotationen (in `FabricObject.customProperties` aufnehmen, kein ZIP-Versionssprung — fehlend = vom User):
```js
createdBy:   'agent',
reason:      'Technik, unbeheizt → nicht EBF',
reviewState: 'proposed' | 'accepted',
```
- Vorschläge gestrichelt gezeichnet
- Ergebnistabelle: Begründung + „Übernehmen“ / „Verwerfen“ / „Alle übernehmen“
- Ein Agenten-Lauf = ein Undo-Schritt
- Agent ändert/löscht vom User gezeichnete Objekte nur nach Rückfrage

## Regelwerk als „Normprofil“

Nicht aus dem Gedächtnis des LLM (ungenau; SIA-Normtexte sind urheberrechtlich geschützt), sondern eigene Zusammenfassung als Datei, die als Systemprompt mitgeht. Austauschbar → EBF, GF/NGF nach SIA 416, Wohnflächen, Fassadenflächen, Fensteranteil … Struktur (Inhalte nur Platzhalter, **nicht geprüft**):

```yaml
profil: Energiebezugsfläche (EBF)
grundlage: SIA 416/1 (in eigenen Worten zusammengefasst)
messweise: Aussenmass, pro Geschoss, innerhalb thermischer Hülle
labels: { zaehlt: "EBF", abzug: "EBF Abzug" }
regeln:
  - id: 1
    text: Beheizte Geschossflächen innerhalb der thermischen Hülle zählen.
  - id: 3
    text: Unbeheizte Räume (Keller, Technik ausserhalb Hülle, Garage) zählen nicht.
    rueckfrage_wenn: Beheizung aus dem Plan nicht erkennbar
  - id: 5
    text: Flächen mit lichter Höhe unter 1.0 m zählen nicht.
    rueckfrage_wenn: Dachgeschoss ohne Schnitt
pflicht_rueckfragen:
  - Verlauf der thermischen Hülle im UG/DG
ausgabe: Summe pro Geschoss + Total, Liste der Abzüge mit Begründung
```

Achtung Normauslegung: Technikräume zählen nicht *pauschal* nicht zur EBF — massgebend ist (gemäss SIA 416/1) thermische Hülle + Beheizung. Genau solche Feinheiten muss das Profil abbilden.

**Designfrage Löcher**: Planli-Polygone haben keine Löcher. Start mit eigenem Label „EBF Abzug“, das die Zusammenfassung subtrahiert (einfacher, transparenter) statt `polygon_difference`.

## Beispiel-Ablauf „EBF für dieses Projekt“
1. `get_project` → 4 Seiten (UG, EG, OG, Schnitt)
2. `get_page_text` → Raumstempel aller Grundrisse
3. `ask_user`: „Ist das UG ausser dem Hobbyraum unbeheizt?“ (Räume hervorgehoben)
4. Pro Geschoss: Kontur (`detect_outline`, bis dahin Vorschlag mit `confidence: low`) als „EBF“, unbeheizte Räume per `region_from_point` als „EBF Abzug“
5. `summarize` → `report` mit Regelverweisen
6. User prüft, korrigiert, übernimmt

## Leitplanken
- Deckel für Tool-Aufrufe/Tokens pro Lauf; gesperrt im Read-Only und in der Demo (wie `analyze_page`)
- Datenschutz: Planbilder/Texte gehen an den LLM-Anbieter → Auftragsbearbeiter in der Datenschutzerklärung (wie Verda), Hinweis beim ersten Gebrauch
- Messen statt glauben: eigene Projekte mit von Hand berechneter EBF als Testsatz; Abweichung in % und Anzahl Rückfragen auswerten (wie `ml/evaluate.py`)

## MVP-Pfad
1. **`get_page_text`** (Server, pdftotext mit bbox) — nützt sofort auch für Plankopf/Seitentitel/Massstab
2. **Zauberstab** `region_from_point` als Prototyp-Skript gegen die `.planli` in `fenster_planli/` (Stempelfläche als Referenz) — zeigt schnell, wie gut es auf echten Plänen geht; danach als normales Editor-Werkzeug
3. **Tool-Executor + Chat-Panel** mit Lese-/Schreib-Tools und Herkunfts-Feldern
4. **Erstes Normprofil (EBF)** + Testsatz
5. Später `detect_outline` / `detect_rooms` (ML), MCP-Server für externe Agenten

Kontext: Wo ein BIM-/IFC-Modell existiert, lässt sich die EBF direkt daraus berechnen — Planlis Nische ist die PDF-Welt.
