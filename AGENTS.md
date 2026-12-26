# Spielregeln für KIs, die an diesem Repo arbeiten

Tiam lässt hier mehrere KIs mitarbeiten (Stand 13.12.2026: Claude und Muse).
Diese Datei gilt für alle. Wer das Repo zum ersten Mal liest: **bitte zuerst
ganz durchlesen.** Mehrere Punkte hier sind nicht Geschmackssache, sondern
würden vier Monate Arbeit zerstören.

---

## 1. Ruhephase — aktiv seit 18.08.2026

**An der Handelslogik wird NICHTS geändert.** Betroffen sind:

- `engine.js` (Signalerzeugung, Bias, Zonen, Stop- und Zielsetzung)
- `tjr_rules.js` (das Regelwerk)
- alle Signal-Parameter und Schwellenwerte

**Warum:** Nur wenn die Logik gleich bleibt, sind die Trades untereinander
vergleichbar. Jede Änderung an der Logik macht alle bisherigen Trades zu einer
anderen Stichprobe — die Statistik fängt dann wieder bei null an. Aktuell
hängen 136 Trades aus 4,1 Monaten daran.

**Erlaubt sind:**
- echte Bugfixes (etwas rechnet nachweislich falsch — nicht: "könnte besser sein")
- alles an Darstellung, Auswertung, Dokumentation
- neue Messungen, solange sie nichts am Handeln ändern

**Nicht erlaubt**, auch wenn es wie eine Verbesserung aussieht: Parameter
drehen, Filter hinzufügen, Zonenlogik anpassen, Zeitfenster ändern.

Wer meint, etwas an der Logik müsse geändert werden: **erst gegen die echten
Kursdaten gegenrechnen, Ergebnis Tiam vorlegen, ihn entscheiden lassen.**
Tiam entscheidet, nicht die Engine und nicht die KI.

---

## 2. Kein Befund wird ohne Gegenrechnung zur Regel

Ein Muster in den Daten ist noch kein Grund, etwas zu ändern. Vor jedem
Vorschlag:

- **2 Standardfehler** sind die Schwelle. Ein Unterschied innerhalb von 2 SE
  ist Rauschen und wird auch so benannt, nicht schöngeredet.
- **Mehrfachtestung korrigieren.** Wer 14 Vergleiche anstellt, braucht etwa
  2,9 SE statt 2, sonst findet man garantiert etwas.
- Bei sechs Werten findet man immer einen, der zufällig gut ausschaut. Das ist
  kein Befund.

Beispiel aus der Projektgeschichte: Der Struktur-Trailing-Stop sah gut aus und
hat beim Nachrechnen über 39 Trades rund 16,8 R gekostet. Ohne Gegenrechnung
wäre er drin geblieben.

---

## 3. Wie viele Trades es wirklich braucht

Stand 13.12.2026, gemessen an den echten 136 Trades:

```
Erwartungswert   +0,096 R je Trade
Streuung (sd)     1,417 R
2-SE-Band        -0,147 bis +0,339   -> die Null liegt drin
```

Damit die Null aus dem Band fällt, braucht es bei dieser Streuung rund
**875 Trades**. Bei 33 Trades im Monat sind das etwa 2,2 Jahre.

**Die oft genannten "200 Trades" reichen dafür nicht** — bei 200 liegt das
Band bei −0,105 bis +0,296, die Null also weiterhin drin. Wer bei 200 Trades
ein Urteil verkündet, verkündet Rauschen.

Schnellerer Weg: Backtest gegen das eigene Kerzenarchiv
(`daten/5min/`, 245.000+ Kerzen seit 11.06.2026) plus die 1.873 bereits
mitgeschriebenen Beobachtungen. Das beantwortet die Frage in Tagen statt in
Jahren. Siehe Punkt 7.

---

## 4. Technische Fallen, die man nicht sieht

### `docs/report_template.html`
- **Keine Klassennamen umbenennen, keine Struktur umbauen.** Die Engine läuft
  dort im Browser und spricht Elemente über Klassennamen an. Ein Umbenennen
  killt die Live-Charts, ohne dass eine Fehlermeldung kommt.
- Diese zwei Zeilen müssen **exakt** so bleiben:
  ```js
  let PRECOMPUTED = __PRECOMPUTED_JSON__;
  const charts = {};
  ```
  `pollForUpdate()` schneidet die Nutzdaten mit
  `/let PRECOMPUTED = ([\s\S]*?);\nconst charts = \{\};/` heraus. Eine
  eingeschobene Zeile dazwischen bricht die Live-Aktualisierung.

### Zeitstempel
- `entryTs` und `resolvedTs` sind **Pseudo-Zeit**: New Yorker Wanduhrzeit, als
  UTC abgelegt. `parseTs(etPseudoDateStr(x))` darauf noch einmal anzuwenden
  zieht den ET-Versatz ein zweites Mal ab. Genau dieser Fehler steckt noch in
  `resolveSignals` (ungefähr Zeile 728) bei `tp1HitTs` — **offener Befund, von
  Tiam noch nicht entschieden**, nicht eigenmächtig anfassen.

### `signals_log.json`
- **Bestehende Einträge behalten ihre alten Werte.** Nicht rückwirkend
  neu bewerten, auch nicht "zur Korrektur".
- Beobachtungen (`beobachtung: true`) zählen nie zu Kontostand oder
  Trefferquote. Sie sind reine Messung.

### Kerzen
- US-Sommerzeitumstellung erzeugt doppelte Zeitstempel. `lightweight-charts`
  braucht streng aufsteigende, eindeutige Zeiten, sonst "Value is null".
  `loadCandles()` führt gleiche Zeitstempel deshalb zusammen — diese Logik
  nicht entfernen.

---

## 4b. Was im Archiv liegt (Stand 13.12.2026)

```
daten/5min/<ASSET>_<JJJJ-MM>.csv   5-Minuten-Kerzen der sechs Werte
daten/5min/_NDX_<JJJJ-MM>.csv      Vergleichsindex für die SMT-Prüfung
daten/1min/<ASSET>_<JJJJ-MM>.csv   1-Minuten-Kerzen  (neu am 13.12.2026)
```

**Warum 1min dazugekommen ist:** Muse hat geprüft, ob sich die Live-Engine aus
dem Archiv nachrechnen lässt — nur 56 von 148 Episoden (37,8 %) waren
reproduzierbar. Ursache: `engine.js` verlangt nach der 5min-Zone noch eine
1min-Bestätigung (`find1minConfirmation`, aufgerufen in Zeile 978) und fällt
ohne m1-Daten auf „Preis ist in der Zone" zurück. Ein Backtest nur aus 5min
misst damit eine **andere** Engine als die laufende.

**Wichtige Folge:** Die 136 bestehenden Trades bleiben nicht rekonstruierbar.
Die 1min-Ebene wurde nie gespeichert und Yahoo gibt nur ~7 Tage her. Das
Archiv baut einen *künftigen* Datensatz auf — es beantwortet die Vorteilsfrage
nicht rückwirkend.

**Nur abgeschlossene Kerzen.** `nurAbgeschlossene()` wirft die letzte Kerze
jeder Reihe weg: zu jeder anderen existiert eine spätere, und die gibt es nur,
wenn die davor abgeschlossen ist. Braucht keinen Vergleich mit „jetzt" und ist
deshalb unabhängig von der Pseudo-Zeit richtig. Nötig, weil `archiviere()`
bestehende Zeitstempel absichtlich nicht überschreibt — eine halbfertig
geschriebene Kerze bliebe sonst für immer halbfertig.

**Offen: Datenmenge.** 1min ist der fünffache Durchsatz. Das 5min-Archiv hat
20 MB bei 245.000 Zeilen für ein halbes Jahr; 1min kommt laufend auf etwa
15–17 MB im Monat, und git behält jede Version. Abgeschlossene Monate sollten
irgendwann gezippt werden. Noch nicht umgesetzt, wird ab etwa Mitte 2027
relevant.

---

## 5. Pushen ohne sich gegenseitig zu überschreiben

Der `tjr-bot` committet **alle 5 Minuten, fünf Stunden am Stück**. Wer direkt
auf `main` pusht:

```bash
git add <nur die eigenen Dateien>
git commit -m "..."
git pull --rebase origin main
git push origin main
```

Ohne `pull --rebase` fliegt entweder der eigene Push raus oder Bot-Commits
gehen verloren. Niemals `git push --force` auf `main`.

Template geändert? Die gebaute Datei (`docs/history.html` etc.) **nicht
von Hand** mitändern — der nächste Bot-Lauf baut sie aus dem Template neu.
Es dauert bis zu einem Lauf (5 Min), bis eine Template-Änderung live ist.

---

## 6. Geheimnisse

In GitHub Actions liegen `BYBIT_DEMO_KEY` und `BYBIT_DEMO_SECRET`.

- **Niemals** in ein Log, eine Ausgabe, einen Kommentar oder eine Datei
  schreiben — auch nicht gekürzt, auch nicht zum Debuggen.
- Keine KI erstellt API-Keys und keine KI nimmt sie entgegen. Wenn Tiam einen
  Key in einen Chat schreibt: darauf hinweisen, dass er ihn löschen und neu
  erstellen soll, und ihn nicht verwenden.
- `bybit_demo.js` zeigt fest verdrahtet auf `https://api-demo.bybit.com` und
  hat eine Laufzeitprüfung dagegen. **Diese Prüfung bleibt drin.** Auf
  `api.bybit.com` liegt Tiams echtes Geld.

---

## 7. Woran als Nächstes gearbeitet werden sollte

Offen und von Tiam noch nicht entschieden:

1. **Backtest gegen das Kerzenarchiv** — erst sinnvoll, sobald genug 1min-
   Historie beisammen ist (seit 13.12.2026 wird mitgeschrieben, siehe 4b).
   Vorher misst er eine andere Engine.
2. **`tp1HitTs`-Doppelumrechnung** (Punkt 4). Bei 18 von 21 TP1-Trades wurden
   beide Hälften am TP1 geschlossen, obwohl `rr2` gesetzt war. Vor dem Fix
   sollten die 21 Trades gegen das Archiv nachgespielt werden.
3. **Bybit-Demo-Anbindung** — liegt still. HTTP 403, CloudFront-Ländersperre
   vom GitHub-Runner aus. Keine Umgehung bauen, das ist eine regulatorische
   Zugangskontrolle. Mögliche Wege: EU-VPS oder Runner auf Tiams Laptop.
4. **Long-Seite** — seit November praktisch ungetestet (2 Long im November,
   0 im Dezember), weil der Markt fiel. Wenn er dreht, fehlen Vergleichsdaten.

## 8. Die Selbstjustierung schlägt nur noch vor (seit 26.12.2026)

`auto_tune.js` läuft weiter in jedem Durchlauf, ändert aber **keinen Wert**
mehr (`NUR_VORSCHLAGEN = true`). Was sie geändert hätte, steht als `VORSCHLAG`
im Log des Laufs. Scharf stellen darf das nur Tiam, frühestens bei der
Auswertung um 180 Trades.

Tatsächliche Änderungen bisher: 10.09.2026 (`MAX_TP1_ADR_MULT` 0,75 -> 0,8) und
24.09.2026 (`NEWS_FENSTER_MIN` 30 -> 45). Beide lagen unter 2 Standardfehlern.
Hier stand bis 26.12. fälschlich nur die erste.

Sie justiert **Zahlenwerte innerhalb harter Grenzen**. Sie schreibt keinen
eigenen Code und darf das auch nicht.
