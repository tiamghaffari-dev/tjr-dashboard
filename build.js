// build.js — fetches live candles from Yahoo Finance (free, no API key), runs
// the TJR engine, adds a supplementary (rule-based, no external API) market-
// context read, sends a push notification on new ENTRY signals via ntfy.sh,
// and renders docs/index.html + docs/chart.html + docs/history.html.
// Run via: NTFY_TOPIC=zzz node build.js
// (NTFY_TOPIC is optional — without it that one feature is skipped, everything
// else keeps working on its own, no paid API key needed anywhere in this file.)
const fs = require("fs");
const path = require("path");
const {
  parseTs, loadCandles, resample, buildSignal, buildAnnotations, computeTrendAndBos,
  medianDailyRange, setTuning,
} = require("./engine.js");
const { evaluateRules, ruleSummary, blockingViolations, KNOWN_GAPS, confluenceScore, setRuleTuning, TJR_RULES } = require("./tjr_rules.js");
const methodeSeite = require("./methode_seite.js");
const { justiere, bereinigen, tageswerte } = require("./auto_tune.js");
const { archiviere, bestand } = require("./kerzen_archiv.js");
const kp = require("./kerzen_packen.js");
const bybit = require("./bybit_demo.js");

const TUNING_PATH = path.join(__dirname, "tuning.json");

function ladeTuning() {
  try {
    return bereinigen(JSON.parse(fs.readFileSync(TUNING_PATH, "utf8")));
  } catch (e) {
    return bereinigen(null);   // erster Lauf oder Datei kaputt -> Standardwerte
  }
}

function speichereTuning(stand) {
  fs.writeFileSync(TUNING_PATH, JSON.stringify(stand, null, 2) + "\n");
}

const NTFY_TOPIC = process.env.NTFY_TOPIC || null;

const STATE_PATH = path.join(__dirname, "state.json");
const SIGNALS_LOG_PATH = path.join(__dirname, "signals_log.json");
// Tiam, 2026-07-12: "die KI soll nur zwischen 15 und 17 Uhr analysieren [...]
// nach 17-18 Uhr soll die KI nichts mehr machen ausser zu schauen ob der
// gesetzte Trade [...] in die richtige Richtung geht. Sonst erinnert er sich
// was er gemacht hat und merkt sich das auch fuers naechste Mal." -
// session_log.json haelt EINEN Eintrag pro Handelstag fest (auch wenn kein
// ENTRY gefeuert ist), damit "kein Setup heute" nicht spurlos verschwindet -
// signals_log.json allein erfasst nur tatsaechliche Entries, keine Tage ohne.
const SESSION_LOG_PATH = path.join(__dirname, "session_log.json");

// Tiam, 2026-07-11: "man scrollt beim Chart und sieht da wurde mal
// analysiert und das war ein Profit oder Fail" — Chart soll die letzten
// 10-20 Tage Historie zeigen (scrollbar wie bei TradingView), nicht nur die
// letzten ~1.5 Tage. FETCH_BUFFER_DAYS gibt beim Datenabruf etwas Puffer
// (Wochenenden/wenig Aktivitaet), damit am Ende wirklich CHART_HISTORY_DAYS
// Tage mit Kerzen uebrig bleiben.
const CHART_HISTORY_DAYS = 20;
const FETCH_BUFFER_DAYS = 5;
const CANDLES_PER_DAY_5M = 288; // 24h * 60min / 5min
const CHART_HISTORY_CANDLES = CHART_HISTORY_DAYS * CANDLES_PER_DAY_5M;
// Fuer den Zeitrahmen-Umschalter im Chart (Tiam, 2026-10-01). Bewusst knapp
// gehalten: 180 Tages- und 60 Wochenkerzen je Wert sind zusammen nur rund
// 20 kB zusaetzlich pro Asset, geben aber genug Verlauf, um Daily-Bias und
// Wochenstruktur wirklich zu sehen statt sie nur als Textzeile zu lesen.
const CHART_DAILY_CANDLES = 180;
const CHART_WEEKLY_CANDLES = 60;

// ---------------------------------------------------------------------------
// UMFELD ZUM EINSTIEGSZEITPUNKT (Marktlage-Bereich, seit 2026-10-15)
// ---------------------------------------------------------------------------
// Tiams Vorgabe im Wortlaut: "das ist eine Anzeige, KEIN zweiter Signalgeber.
// Die Marktlage darf ein Signal nicht erzeugen, nicht blockieren und nicht die
// Zielsetzung aendern." Genau so ist es gebaut:
//
//  - Es wird KEIN Netzaufruf gemacht. Gelesen wird ausschliesslich die lokale
//    Datei daten/marktlage/historie.json, die der eigene Marktlage-Workflow
//    schreibt. Ein Yahoo-Ausfall kann den TJR-Lauf also nicht treffen.
//  - Sogar das require() steckt in einem try/catch: selbst ein kaputtes
//    Marktlage-Modul darf den Report nicht aufhalten.
//  - Das Umfeld wird NUR in logNewSignal angehaengt - also erst, nachdem das
//    Signal vollstaendig feststeht. Es gibt keinen Pfad, auf dem ein
//    Umfeldwert in buildSignal, in eine Regelpruefung oder in Ziel und Stop
//    gelangen koennte.
//  - Faellt irgendetwas davon aus, steht umfeld:null im Log. Ein fehlender
//    Wert ist "unbekannt", niemals "neutral".
//
// Bestehende Eintraege bleiben unveraendert und haben kein Feld - die
// Auswertung muss sie getrennt zaehlen, nicht als unauffaelliges Umfeld.
let histModul = null;
try {
  histModul = require("./marktlage_historie.js");
} catch (e) {
  console.error("Marktlage-Modul nicht ladbar, Umfeld wird nicht mitgeschrieben:", e.message);
}

const UMFELD_HISTORIE_PATH = path.join(__dirname, "daten", "marktlage", "historie.json");
let umfeldHistorie = null;

function ladeUmfeldHistorie() {
  if (!histModul) return;
  try {
    if (!fs.existsSync(UMFELD_HISTORIE_PATH)) {
      console.log("Umfeld-Historie noch nicht vorhanden - Signale werden ohne Umfeld geloggt.");
      return;
    }
    const roh = JSON.parse(fs.readFileSync(UMFELD_HISTORIE_PATH, "utf8"));
    if (roh && typeof roh === "object" && !Array.isArray(roh)) {
      umfeldHistorie = roh;
      const tage = Object.keys(roh);
      console.log(`Umfeld-Historie geladen: ${tage.length} Handelstage (${tage[0]} bis ${tage[tage.length - 1]}).`);
    }
  } catch (e) {
    console.error("Umfeld-Historie nicht lesbar (wird ignoriert):", e.message);
  }
}

// TJR-Symbol -> Yahoo-Symbol des Marktlage-Bereichs. Ohne diese Zuordnung
// bekaeme jeder Trade die Schwankungsbreite eines fremden Werts.
const UMFELD_SYMBOL = {
  BTCUSD: "BTC-USD", ETHUSD: "ETH-USD", XRPUSD: "XRP-USD",
  GBPUSD: "GBPUSD=X", "^GSPC": "^GSPC", GCUSD: "GC=F",
};

function umfeldFuerSignal(assetSymbol, firedAtTs) {
  if (!umfeldHistorie || !histModul) return null;
  try {
    const zeile = histModul.zeileZuZeitpunkt(umfeldHistorie, firedAtTs);
    if (!zeile) return null;
    const y = UMFELD_SYMBOL[assetSymbol] || null;
    const w = (y && zeile.schwankung) ? zeile.schwankung[y] : null;
    const st = (y && zeile.schwankungStufe) ? zeile.schwankungStufe[y] : null;
    return {
      handelstag: zeile.handelstag,
      // "nachgerechnet" heisst: aus den Kursen dieses Tages rekonstruiert,
      // ohne Blick in die Zukunft. "live" heisst: am Tag selbst geschrieben.
      quelle: zeile.quelle || "live",
      vix: typeof zeile.vix === "number" ? zeile.vix : null,
      vixPerzentil: typeof zeile.vixPerzentil === "number" ? zeile.vixPerzentil : null,
      schwankung: typeof w === "number" ? w : null,
      schwankungStufe: st || null,
      sektorAllesRauschen: typeof zeile.sektorAllesRauschen === "boolean" ? zeile.sektorAllesRauschen : null,
      // null heisst UNBEKANNT (nachgerechnete Tage haben keinen Terminfeed),
      // nicht "keine Termine".
      termineHeute: typeof zeile.termineHeute === "number" ? zeile.termineHeute : null,
    };
  } catch (e) {
    return null;
  }
}

const ASSETS = [
  { name: "Bitcoin", symbol: "BTCUSD", display: "BTCUSD", icon: "₿" },
  { name: "Ethereum", symbol: "ETHUSD", display: "ETHUSD", icon: "Ξ" },
  { name: "XRP", symbol: "XRPUSD", display: "XRPUSD", icon: "✧" },
  { name: "GBP/USD", symbol: "GBPUSD", display: "GBPUSD", icon: "£" },
  { name: "S&P 500", symbol: "^GSPC", display: "^GSPC", icon: "▦" },
  { name: "Gold", symbol: "GCUSD", display: "XAUUSD (via GCUSD)", icon: "◎" },
];
const NEWS_CURRENCIES = ["USD", "GBP"];

function fmtDate(d) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

async function fetchJson(url, label, opts) {
  const res = await fetch(url, { signal: AbortSignal.timeout(20000), ...(opts || {}) });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`${label}: HTTP ${res.status} ${body.slice(0, 200)}`);
  }
  return res.json();
}

// ts-Konvention beibehalten: der gesamte Rest des Systems (Session-Marker in
// report_template.html, Chart-Anzeige etc.) geht davon aus, dass `ts` eine
// naive ET-Uhrzeit ist, die ALS UTC interpretiert wird (siehe engine.js
// parseTs-Kommentar - so hat FMP die Daten geliefert, und alles baut darauf
// auf). Binance/Yahoo liefern echte UTC-Zeitstempel - diese Funktion wandelt
// sie in dieselbe "ET-Uhrzeit-als-UTC-verkleidet"-Konvention um, damit KEIN
// anderer Teil des Codes (Session-Fenster, Chart-Achsen etc.) angepasst
// werden muss.
function etPseudoDateStr(utcMs) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
  }).formatToParts(new Date(utcMs));
  const get = (t) => parts.find((p) => p.type === t).value;
  let hh = get("hour");
  if (hh === "24") hh = "00"; // Intl-Eigenheit: Mitternacht kann als "24" kommen
  return `${get("year")}-${get("month")}-${get("day")} ${hh}:${get("minute")}:${get("second")}`;
}

// Kostenlose, kein-Key-noetige Yahoo-Finance-Chart-API (dieselbe Quelle, die
// z.B. die verbreitete 'yfinance'-Bibliothek nutzt) - fuer ALLE 6 Assets,
// auch Krypto. Binance's REST-API (urspruenglich fuer Krypto genutzt) blockt
// GitHub Actions' IP-Bereiche geografisch (HTTP 451 "restricted location") -
// das betrifft nur den Server-seitigen Datenabruf hier, NICHT den Live-Tick-
// WebSocket im Dashboard (der laeuft im Browser des Nutzers, andere IP/Netz,
// funktioniert weiterhin). Liefert die gewuenschte Zeitspanne in EINEM
// Aufruf (kein Paging noetig).
async function fetchYahooChart(yahooSymbol, interval, rangeDays) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooSymbol)}?interval=${interval}&range=${rangeDays}d`;
  const data = await fetchJson(url, `${yahooSymbol} yahoo ${interval}`, {
    headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" },
  });
  const result = data && data.chart && data.chart.result && data.chart.result[0];
  if (!result) {
    const err = data && data.chart && data.chart.error;
    throw new Error(`${yahooSymbol} yahoo ${interval}: kein Ergebnis (${err ? JSON.stringify(err) : "leer"})`);
  }
  const ts = result.timestamp || [];
  const quote = result.indicators && result.indicators.quote && result.indicators.quote[0];
  if (!quote) throw new Error(`${yahooSymbol} yahoo ${interval}: keine Kursdaten im Ergebnis`);
  const rows = [];
  for (let i = 0; i < ts.length; i += 1) {
    const o = quote.open[i]; const h = quote.high[i]; const l = quote.low[i]; const c = quote.close[i];
    if (o == null || h == null || l == null || c == null) continue; // Handelsluecke
    rows.push({
      date: etPseudoDateStr(ts[i] * 1000), open: o, high: h, low: l, close: c, volume: (quote.volume && quote.volume[i]) || 0,
    });
  }
  return rows;
}

// S&P500 hat keine kostenlose Echtzeit-Index-Quelle - SPY-ETF folgt dem Index
// fast 1:1 (Tiams Freigabe). Gold als GC=F (COMEX-Future - Yahoos tatsaechlich
// funktionierender Gold-Ticker, "XAUUSD=X" existiert dort nicht/404).
const YAHOO_SYMBOL_MAP = {
  BTCUSD: "BTC-USD", ETHUSD: "ETH-USD", XRPUSD: "XRP-USD",
  GBPUSD: "GBPUSD=X", GCUSD: "GC=F", "^GSPC": "SPY",
};

const YAHOO_INTERVAL_MAP = { "1hour": "1h", "5min": "5m", "1min": "1m" };

async function fetchCandles(asset, interval, from, to) {
  const yahooSymbol = YAHOO_SYMBOL_MAP[asset.symbol];
  if (!yahooSymbol) {
    throw new Error(`${asset.symbol}: keine kostenlose Datenquelle konfiguriert`);
  }
  const yahooInterval = YAHOO_INTERVAL_MAP[interval] || "5m";
  const rangeDays = Math.ceil((to.getTime() - from.getTime()) / 86400000) + 2;
  const raw = await fetchYahooChart(yahooSymbol, yahooInterval, rangeDays);
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(`${asset.symbol} ${interval}: keine Kerzen erhalten`);
  }
  return loadCandles(raw);
}

// Tiam, 2026-07-24: "mehr Daten von irgendwo, die Analyse verbessern" - TJRs
// eigenes Framework listet SMT ("smt") gleichrangig neben BOS/iFVG als
// Bestaetigungssignal (siehe engine.js findSmtDivergence-Kommentar), war
// bisher immer zurueckgestellt weil der Nasdaq (fuer den S&P-500-Vergleich)
// auf dem alten FMP-Plan blockiert war. Ueber Yahoo ist ^NDX kostenlos
// erreichbar - nur fuer ^GSPC konfiguriert, da TJR SMT selbst nur "on
// indexes" beschreibt und Crypto/Forex/Gold keinen offensichtlichen
// Divergenz-Partner unter Tiams 6 Assets haben (siehe project_tjr_strategy
// Memory).
const SMT_CORRELATED_YAHOO_SYMBOL = { "^GSPC": "^NDX" };

async function fetchCorrelatedCandles(asset, interval, from, to) {
  const yahooSymbol = SMT_CORRELATED_YAHOO_SYMBOL[asset.symbol];
  if (!yahooSymbol) return [];
  const yahooInterval = YAHOO_INTERVAL_MAP[interval] || "5m";
  const rangeDays = Math.ceil((to.getTime() - from.getTime()) / 86400000) + 2;
  const raw = await fetchYahooChart(yahooSymbol, yahooInterval, rangeDays);
  if (!Array.isArray(raw) || raw.length === 0) return [];
  return loadCandles(raw);
}

// Tiam, 2026-07-14 (nach TJR Boot Camp Day 43 "Weekly Analysis"): TJR startet
// seine Wochenvorbereitung immer auf Monats-/Wochenchart-Ebene und wendet
// dort dasselbe Equilibrium-Tool (Mittelpunkt zwischen Hoch/Tief, TJRs
// 0/0.5/1-Fib) an, das er auch auf 4H/15min nutzt, BEVOR er auf Daily/15min
// runterzoomt. Rein informativer Kontext ("wo stehen wir im groesseren
// Bild") - fliesst bewusst NICHT in buildSignal()/die Entry-Gating-Logik
// ein, aus derselben Vorsicht wie bei SMT Divergence/Equilibrium-als-Entry-
// Trigger (siehe Memory project_tjr_strategy - beide warten noch auf Tiams
// Bestaetigung, bevor sie den Trigger selbst beeinflussen duerfen).
const WEEKLY_LOOKBACK_WEEKS = 12;

async function fetchWeeklyCandles(asset) {
  const yahooSymbol = YAHOO_SYMBOL_MAP[asset.symbol];
  if (!yahooSymbol) return [];
  const raw = await fetchYahooChart(yahooSymbol, "1wk", 400);
  if (!Array.isArray(raw) || raw.length === 0) return [];
  return loadCandles(raw);
}

// bias: liegt der aktuelle Wochenschlusskurs ueber oder unter dem
// Equilibrium der letzten WEEKLY_LOOKBACK_WEEKS Wochen.
function computeWeeklyContext(weeklyCandles) {
  if (!weeklyCandles || weeklyCandles.length < 2) return null;
  const recent = weeklyCandles.slice(-WEEKLY_LOOKBACK_WEEKS);
  const high = Math.max(...recent.map((c) => c.high));
  const low = Math.min(...recent.map((c) => c.low));
  const equilibrium = (high + low) / 2;
  const current = recent[recent.length - 1].close;
  const bias = current >= equilibrium ? "bullish" : "bearish";
  // Tiam, 2026-08-10 (Bootcamp Tag 35/36, selbst transkribiert): TJR leitet die
  // Richtung aus der STRUKTUR ab, nicht aus der Lage zum Equilibrium. Das
  // bestehende `bias`-Feld (Preis ueber/unter Wochen-Equilibrium) bleibt
  // unveraendert, weil computeMarketContextOpinion() darauf aufbaut - hier kommt
  // die strukturelle Lesart als SEPARATES Feld dazu, damit Regel R10 dasselbe
  // BOS-Kriterium benutzt wie Daily und 4H.
  let structureBias = null;
  try {
    const { bosEvents } = computeTrendAndBos(weeklyCandles);
    if (bosEvents.length) {
      structureBias = bosEvents[bosEvents.length - 1].dir === "up" ? "bullish" : "bearish";
    }
  } catch (e) {
    console.error("Wochen-Strukturbias nicht bestimmbar (R10 bleibt \"unbekannt\"):", e.message || e);
  }
  return {
    bias, structureBias, equilibrium, high, low, current, weeksUsed: recent.length,
  };
}

// Tiam, 2026-08-10 (nach eigener Transkription von Bootcamp Tag 34 "Taegliche
// Voreingenommenheit"): TJR bestimmt den Bias TOP-DOWN und zwar ausdruecklich
// auf dem DAILY, nicht auf dem 4H. Sinngemaess aus dem Transkript:
// "we use the daily - I like to use the daily [...] to figure out my daily
// bias [...] what is the daily market structure? we [broke] to the downside
// -> bearish on the daily", davor als Rahmen "figure out where [price is]
// going on the weekly". Und die Warnung: gegen den Daily Bias handeln heisst
// "you'll probably end up being a very short lived trade or you just losing".
//
// Unsere Engine hat den Bias bisher aus dem letzten 4H-BOS gezogen - eine
// EIGENE Vereinfachung (dokumentiert als KNOWN_GAPS G1 in tjr_rules.js), und
// genau das Feld mit dem groessten Problem (13x These falsch gegen 6x richtig).
//
// WICHTIG - bewusst NICHT scharf geschaltet: die Quelle ist ein maschinelles
// Transkript mit Wortfehlern, kein woertliches Zitat vom Bildschirm. Der
// Daily-Bias wird hier nur BERECHNET und als nicht-blockierende Regel R9
// mitgeschrieben, damit die Obduktions-Validierung (history.html) ueber die
// naechsten Wochen selbst misst, ob "stimmt mit Daily ueberein" tatsaechlich
// mit Gewinnen korreliert. Erst dann - und nur mit Tiams Zustimmung - darf das
// den Trigger beeinflussen. Dieselbe Vorsicht wie bei "Entry zu frueh", das
// sich als Scheinbefund herausgestellt hat.
const DAILY_LOOKBACK_DAYS = 200;

async function fetchDailyCandles(asset) {
  const yahooSymbol = YAHOO_SYMBOL_MAP[asset.symbol];
  if (!yahooSymbol) return [];
  const raw = await fetchYahooChart(yahooSymbol, "1d", DAILY_LOOKBACK_DAYS);
  if (!Array.isArray(raw) || raw.length === 0) return [];
  return loadCandles(raw);
}

// Daily-Marktstruktur: Richtung des juengsten Strukturbruchs auf dem
// Tageschart - exakt dieselbe BOS-Definition wie ueberall sonst (Close jenseits
// des Swings, Docht zaehlt nicht; Bootcamp Tag 6, woertlich belegt).
function computeDailyBias(dailyCandles) {
  if (!dailyCandles || dailyCandles.length < 20) return null;
  const { bosEvents } = computeTrendAndBos(dailyCandles);
  if (!bosEvents.length) return null;
  const last = bosEvents[bosEvents.length - 1];
  const closes = dailyCandles.slice(-30);
  return {
    bias: last.dir === "up" ? "bullish" : "bearish",
    bosTs: last.ts,
    bosLevel: last.level,
    bosCount30d: bosEvents.filter((b) => b.ts >= closes[0].ts).length,
    candlesUsed: dailyCandles.length,
  };
}

async function analyzeAsset(asset) {
  const today = new Date();
  const from1h = new Date(today); from1h.setDate(from1h.getDate() - 30);
  const from5m = new Date(today); from5m.setDate(from5m.getDate() - (CHART_HISTORY_DAYS + FETCH_BUFFER_DAYS));
  // Yahoo begrenzt interval=1m auf ca. 7 Tage Lookback - mehr braucht die
  // 1min-Bestaetigungsstufe (siehe engine.js find1minConfirmation()) ohnehin
  // nicht, die schaut immer nur ab dem juengsten 5min-Bestaetigungszeitpunkt
  // nach vorne (typischerweise Minuten bis wenige Stunden zurueck).
  const from1m = new Date(today); from1m.setDate(from1m.getDate() - 5);
  const df1h = await fetchCandles(asset, "1hour", from1h, today);
  const df5m = await fetchCandles(asset, "5min", from5m, today);
  // Tiam, 2026-07-15 (nach TJRs eigenem Execution-Checklist im 5h "Beginners
  // Guide"-Video): "scale to 5 min timeframe, wait for confirmation
  // (bos,ifvg,smt) ... wait for 5 min continuation (fvg,ob,bb,eq)" - ltf war
  // bisher auf 15min resampelt, jetzt bewusst die rohen 5min-Kerzen direkt
  // (kein resample mehr), sowohl fuer die Signal-Logik als auch fuer die
  // Chart-Anzeige (dieselbe Serie - siehe CANDLES_PER_DAY_5M unten), damit
  // Annotation-Zeitstempel (buildAnnotations' zoneTs etc.) IMMER exakt auf
  // eine echte Kerze der angezeigten Chart-Serie treffen (ein Mismatch
  // zwischen einer 5min-basierten Zone und einem 15min-Chart wuerde
  // drawZoneBox()s Kerzen-Lookup in report_template.html sonst brechen).
  let df1m = [];
  try {
    df1m = await fetchCandles(asset, "1min", from1m, today);
  } catch (e) {
    console.error(`1min-Kerzen-Abruf fehlgeschlagen fuer ${asset.name} (1min-Bestaetigungs-Gate wird uebersprungen):`, e.message || e);
  }
  let correlatedLtf = [];
  try {
    correlatedLtf = await fetchCorrelatedCandles(asset, "5min", from5m, today);
  } catch (e) {
    console.error(`SMT-Vergleichsindex-Abruf fehlgeschlagen fuer ${asset.name} (SMT-Bestaetigung wird uebersprungen):`, e.message || e);
  }
  const htf = resample(df1h, 240);
  const ltf = df5m;
  // ==========================================================================
  // 15-MINUTEN-STUFE (Tiam, 2026-10-01)
  // ==========================================================================
  // TJRs Hauptcheckliste nennt ausdruecklich 5min ("scale to 5 min timeframe,
  // wait for confirmation ... wait for 5 min continuation"). In Bootcamp Day 35
  // beschreibt er aber dieselbe Kette auf 15min: "we're looking for [liquidity]
  // sweeps on a fifteen minute, we're looking for [BOS] from a fifteen minute,
  // and then [an] order block entry".
  //
  // Deshalb bewusst als RUECKFALL, nicht als Ersatz: zuerst 5min (die belegte
  // Standardvariante), und nur wenn dort KEIN Einstieg steht, wird dasselbe
  // Verfahren auf 15min geprueft. So kommen Setups dazu, die bisher durchfielen,
  // ohne dass die bisherigen Trades sich veraendern - und `signalTf` haelt
  // fest, woher ein Trade stammt, damit sich beide Gruppen spaeter getrennt
  // auswerten lassen. Genau das fehlte beim Order-Block-Anker, wo zwei
  // Aenderungen gleichzeitig nicht mehr zuordenbar gewesen waeren.
  let sig = buildSignal(htf, ltf, df1m, undefined, undefined, undefined, correlatedLtf);
  let ltfFuerAnzeige = ltf;
  let signalTf = "5m";
  if (sig.signal !== "ENTRY") {
    const ltf15 = resample(ltf, 15);
    try {
      const sig15 = buildSignal(htf, ltf15, df1m, undefined, undefined, undefined, correlatedLtf);
      if (sig15.signal === "ENTRY") {
        sig = sig15;
        ltfFuerAnzeige = ltf15;
        signalTf = "15m";
      }
    } catch (e) {
      console.error(`15min-Pruefung fehlgeschlagen fuer ${asset.name} (wird ignoriert):`, e.message || e);
    }
  }
  sig.signalTf = signalTf;
  // Die Annotationen MUESSEN aus derselben Kerzenreihe kommen wie das Signal.
  // Sonst zeichnet der Chart eine andere Zone, als der Trade benutzt - genau
  // der Fehler, der beim Order-Block-Anker an beiden Aufrufstellen korrigiert
  // werden musste.
  const ann = buildAnnotations(htf, ltfFuerAnzeige, undefined, correlatedLtf);
  // CHART_HISTORY_CANDLES (~20 Tage) werden an den Client geschickt, damit man
  // im Chart weit genug zurueckscrollen kann, um vergangene Analysen/Signale
  // zu sehen (siehe CHART_HISTORY_DAYS oben). ltfFull (volle Rohreihe inkl.
  // FETCH_BUFFER_DAYS) wird separat zurueckgegeben fuer resolveSignals()
  // weiter unten, die auch aeltere offene Paper-Trades noch aufloesen muss.
  // Tiam, 2026-10-01: Der Chart soll zwischen Zeitrahmen umschaltbar sein.
  // 5min/15min/1h/4h lassen sich im Browser aus `ltf` rechnen - Tages- und
  // Wochenkerzen NICHT: `ltf` deckt nur rund 20 Tage ab, daraus wuerden 3
  // Wochenkerzen. Diese beiden Reihen werden hier ohnehin schon geholt (fuer
  // Daily Bias und Wochentrend), also werden sie jetzt einfach mitgeschickt.
  // Nur Anzeige, kein Einfluss auf ein Signal.
  let weeklyTrend = null;
  let weeklyCandlesOut = null;
  try {
    const weeklyCandles = await fetchWeeklyCandles(asset);
    weeklyTrend = computeWeeklyContext(weeklyCandles);
    weeklyCandlesOut = weeklyCandles.slice(-CHART_WEEKLY_CANDLES);
  } catch (e) {
    console.error(`Wochentrend-Abruf fehlgeschlagen fuer ${asset.name} (wird ignoriert):`, e.message || e);
  }
  let dailyBias = null;
  let dailyCandlesOut = null;
  try {
    const dailyCandles = await fetchDailyCandles(asset);
    dailyBias = computeDailyBias(dailyCandles);
    dailyCandlesOut = dailyCandles.slice(-CHART_DAILY_CANDLES);
  } catch (e) {
    console.error(`Daily-Bias-Abruf fehlgeschlagen fuer ${asset.name} (Regel R9 bleibt "unbekannt"):`, e.message || e);
  }
  return {
    // m1Full/korreliertFull nur fuers Archiv (13.12.2026) - die Signal-Logik
    // bekommt dieselben Reihen weiter direkt als Argument, nichts aendert sich
    // am Handeln. Siehe kerzen_archiv.js.
    m1Full: df1m, korreliertFull: correlatedLtf,
    sig, ann, ltf: ltf.slice(-CHART_HISTORY_CANDLES), ltfFull: ltf, weeklyTrend, dailyBias,
    chartDaily: dailyCandlesOut, chartWeekly: weeklyCandlesOut,
    // Tiam, 2026-07-14: "die KI kann auch manchmal selber denken und schauen ob
    // es vllt doch ein entry gibt [...] da es ja auch auf dem gesamten Markt
    // zugreifen kann" - getAiAssessment() bekam bisher nur die letzten 20
    // LTF-Kerzen (15min). Damit die KI wirklich das GROESSERE Bild sieht (nicht
    // nur einen kleinen Ausschnitt), wird hier zusaetzlich ein HTF (4H)
    // Kontext mitgegeben - genug fuer ein paar Handelstage Trendverlauf.
    htfRecent: htf.slice(-30),
  };
}

// Nutzt ForexFactory's oeffentlichen Kalender-Feed (via nfs.faireconomy.media,
// dem Datenanbieter hinter forexfactory.com/calendar — kein API-Key noetig,
// kein Scraping der HTML-Seite). Ersetzt den FMP economic-calendar-Endpoint,
// der auf Tiams Plan dauerhaft HTTP 402 (Restricted Endpoint) lieferte.
// Feed liefert die aktuelle Kalenderwoche; wir filtern auf USD/GBP + High-
// Impact + heutiges Datum (UTC-Tag, wie beim Rest von build.js). Gibt exakt
// dieselbe Form {date, event, currency, impact} wie vorher zurueck, damit
// Templates und der KI-Prompt in getAiAssessment() unveraendert bleiben.
async function loadNews() {
  const url = "https://nfs.faireconomy.media/ff_calendar_thisweek.json";
  const events = await fetchJson(url, "forexfactory-calendar");
  if (!Array.isArray(events)) return [];
  const todayUtc = fmtDate(new Date());
  return events
    .filter((e) => NEWS_CURRENCIES.includes(e.country) && e.impact === "High")
    .filter((e) => {
      const d = new Date(e.date);
      return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === todayUtc;
    })
    .map((e) => ({
      date: e.date, event: e.title, currency: e.country, impact: e.impact,
    }));
}

// Supplementary, non-authoritative market-context read on top of the
// mechanical engine. Never overrides sig.signal, never gets logged to
// signals_log.json / paper-traded — purely an extra text note shown alongside
// the mechanical result.
//
// Tiam, 2026-07-14: "die KI kann auch manchmal selber denken und schauen ob
// es vllt doch ein entry gibt oder nicht da es ja auch auf dem gesamten Markt
// zugreifen kann um zu sehen ob es steigt oder sinken wurde" - first version
// of this used the Anthropic API (see git branch backup-ai-llm-2026-07-14 for
// that version, kept as a reference/fallback). Tiam then hit "credit balance
// too low" on his fresh Anthropic account and said (same day): "ich dachte
// die gratis dings ist momentan ausreichend fuer eine weile [...] kannst du
// es nicht anders machen? also komplett unabhaengig von solchen sachen und
// die Webseite arbeitet von alleine" - any hosted LLM API needs paid credits
// once a free quota is used/unavailable, that's not something buildable
// around. Explicit choice via follow-up: try a version with NO external
// provider at all first, keep the LLM version backed up in case he wants to
// pay for it later. This function is the result: a fully synchronous,
// deterministic, zero-cost heuristic that reads the SAME broader-market
// inputs (4H trend momentum, weekly bias, 5min momentum, distance from the
// recent range, today's high-impact news) an LLM prompt would have been
// given, and combines them into a short German read - no network call, no
// API key, no billing dependency, runs identically forever.
function pctChange(a, b) {
  if (!a) return 0;
  return (b - a) / Math.abs(a);
}

function computeMarketContextOpinion(asset, sig, ltf, htfRecent, weeklyTrend, newsEvents) {
  const mechDir = sig.bias === "bullish" ? 1 : sig.bias === "bearish" ? -1 : 0;
  if (mechDir === 0) {
    return "Noch kein klarer 4H-Bias vorhanden - fuer eine Kontext-Einschaetzung fehlt aktuell die Grundlage.";
  }

  // Weekly bias agreement (already computed elsewhere, see computeWeeklyContext).
  const weeklyDir = weeklyTrend ? (weeklyTrend.bias === "bullish" ? 1 : weeklyTrend.bias === "bearish" ? -1 : 0) : 0;

  // 4H momentum: majority direction of the last 8 HTF candles (~1-2 Handelstage).
  const htfSample = (htfRecent || []).slice(-8);
  const htfGreens = htfSample.filter((c) => c.close >= c.open).length;
  const htfMomentumDir = htfSample.length ? (htfGreens > htfSample.length / 2 ? 1 : htfGreens < htfSample.length / 2 ? -1 : 0) : 0;

  // Kurzfrist-Momentum: Nettobewegung ueber die letzten 60 LTF-Kerzen (5min
  // seit 2026-07-15, vorher 15min - Fensterbreite bewusst verdreifacht, damit
  // dieselbe ~5h-Zeitspanne wie zuvor abgedeckt bleibt, nicht nur ~100min).
  const ltfSample = ltf.slice(-60);
  const ltfNetDir = ltfSample.length >= 2
    ? Math.sign(pctChange(ltfSample[0].close, ltfSample[ltfSample.length - 1].close))
    : 0;

  // Exhaustion check: where does the current price sit within the recent 4H range?
  // Very close to the top of the range on a bullish bias (or bottom on bearish)
  // suggests the move may already be extended - worth flagging as caution, not
  // as a reason to change the mechanical signal.
  let exhaustionNote = "";
  if (htfSample.length >= 5) {
    const highs = htfSample.map((c) => c.high);
    const lows = htfSample.map((c) => c.low);
    const rangeHigh = Math.max(...highs);
    const rangeLow = Math.min(...lows);
    const range = rangeHigh - rangeLow;
    if (range > 0) {
      const pos = (sig.currentPrice - rangeLow) / range; // 0 = am Tief, 1 = am Hoch
      if (mechDir === 1 && pos > 0.85) exhaustionNote = " Kurs steht nahe am oberen Rand der juengsten 4H-Range - moeglicherweise schon weit gelaufen.";
      if (mechDir === -1 && pos < 0.15) exhaustionNote = " Kurs steht nahe am unteren Rand der juengsten 4H-Range - moeglicherweise schon weit gelaufen.";
    }
  }

  const newsNote = (newsEvents && newsEvents.length) ? " Heute High-Impact-News angekuendigt - kann kurzfristig fuer Ausschlaege sorgen." : "";

  const signals = [
    { label: "Wochentrend", dir: weeklyDir },
    { label: "4H-Momentum", dir: htfMomentumDir },
    { label: "5min-Momentum", dir: ltfNetDir },
  ].filter((s) => s.dir !== 0);
  const agreeing = signals.filter((s) => s.dir === mechDir);
  const disagreeing = signals.filter((s) => s.dir !== mechDir);

  const dirLabel = mechDir === 1 ? "long" : "short";
  const plural = (arr) => arr.length > 1;
  let lead;
  if (signals.length === 0) {
    lead = `Kein zusaetzlicher Kontext (Woche/4H/5min) verfuegbar, um den ${dirLabel}-Bias zu stuetzen oder zu widerlegen.`;
  } else if (agreeing.length === signals.length) {
    const verb = plural(agreeing) ? "zeigen" : "zeigt";
    lead = `Gesamtbild stuetzt den ${dirLabel}-Bias: ${agreeing.map((s) => s.label).join(", ")} ${verb} in dieselbe Richtung.`;
  } else if (agreeing.length === 0) {
    const verb = plural(disagreeing) ? "zeigen" : "zeigt";
    lead = `Gesamtbild widerspricht dem ${dirLabel}-Bias: ${disagreeing.map((s) => s.label).join(", ")} ${verb} in die Gegenrichtung - Vorsicht.`;
  } else {
    const verb1 = plural(agreeing) ? "stuetzen" : "stuetzt";
    lead = `Gemischtes Bild: ${agreeing.map((s) => s.label).join(", ")} ${verb1} den ${dirLabel}-Bias, ${disagreeing.map((s) => s.label).join(", ")} nicht.`;
  }

  return `${lead}${exhaustionNote}${newsNote}`;
}

function loadPrevState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
  } catch (e) {
    return {};
  }
}

function loadSignalsLog() {
  try {
    return JSON.parse(fs.readFileSync(SIGNALS_LOG_PATH, "utf8"));
  } catch (e) {
    return [];
  }
}

function loadSessionLog() {
  try {
    return JSON.parse(fs.readFileSync(SESSION_LOG_PATH, "utf8"));
  } catch (e) {
    return [];
  }
}

// Automatisches Paper-Trading-Tracking (Tiam, 2026-07-11: "die KI soll selber
// analysieren, schauen ob es profitabel oder nicht ist und lernt dabei dazu"
// - ausdruecklich OHNE manuelles Melden durch Tiam). Jedes ENTRY-Signal wird
// beim Entstehen geloggt (logNewSignal) und bei jedem folgenden Build-Lauf
// gegen die frisch geholten Kerzen aufgeloest (resolveSignals), bis Stop oder
// Target getroffen wird. Gleiche konservative Tie-Break-Regel wie im
// historischen Backtest (Backtest/backtest.py backtest_signals(): Stop wird
// VOR Target geprueft, falls beides in derselben Kerze passiert) - damit
// Live-Tracking und Backtest konsistent bleiben. Ergebnis landet dauerhaft in
// signals_log.json (im Repo committed, siehe .github/workflows/update.yml),
// nicht nur in einem Cowork-Memory - die eigentliche "Lern"-Auswertung
// (wiederkehrende Fehlermuster erkennen) passiert separat beim periodischen
// Review dieser Datei, siehe Memory project_tjr_trade_journal.
const STALE_DAYS = 10;
// Wie lange ein noch nicht ausgefuehrter Einstieg gueltig bleibt. TJRs Setups
// sind Intraday - ein Limit an der Zone, das binnen dieser Frist nicht
// beruehrt wird, ist tot, und der Kontext (Sweep, Bestaetigung) ist es auch.
// Bewusst grosszuegig gewaehlt: lieber ein Trade zu viel geprueft als ein
// echter verworfen. Kandidat fuer die Selbstjustierung, sobald genug
// korrigierte Trades vorliegen.
const FILL_WINDOW_H = 8;
// Tiam, 2026-07-22 (Korrektheits-Audit auf eigenen Wunsch: "arbeite weiter an
// der KI [...] das sie wirklich alles korrekt macht"): entryTs ist ein
// echter UTC-Zeitstempel (Date.now() beim Loggen), aber jede Kerze in
// ltfFull.ts liegt in der Pseudo-Zeit-Domain (siehe engine.js parseTs-
// Kommentar / etPseudoDateStr oben - dieselbe Domain-Mischung, die schon den
// Chart-Deep-Link-Bug verursacht hat, hier aber in der eigentlichen
// Trade-Aufloesung selbst). rec.entryTs >= ... direkt zu vergleichen bedeutet
// effektiv, dass die ersten ~4-5 echten Stunden (ET/UTC-Offset, DST-
// abhaengig) nach JEDEM Entry komplett uebersprungen wurden - die real
// resolvedTs-Werte in signals_log.json landen dadurch immer exakt auf dem
// naechsten 5min-Pseudo-Zeit-Raster-Punkt >= entryTs, unabhaengig davon, was
// der Kurs in den echten Stunden dazwischen tatsaechlich gemacht hat (durch
// echte Kerzendaten verifiziert: alle bisherigen "1-7 Minuten"-Verluste sind
// dieses Artefakt, keine echten sofortigen Reversals). Fix: entryTs erst
// durch dieselbe real->pseudo-Pipeline schicken wie die Kerzen selbst, bevor
// verglichen wird.
// Tiam, 2026-07-24: "mehrere take profits [...] es kann sein das es ueber
// ein oldtime high geht und auch vllt noch ueber ein anderes aber dann waere
// das erste oldtime high ja der stop loss" - wenn buildSignal() ein zweites
// Key-Level (TP2) gefunden hat (rec.partialExit), laeuft die Aufloesung jetzt
// zweistufig statt einstufig:
//   "open"    -> Stop (rec.trailStop, startet = rec.stop) oder TP1 (rec.target)
//                wird zuerst beruehrt. TP1 zuerst (nur wenn partialExit) heisst
//                NICHT sofort "win" - 50% der Position gilt als am TP1-Preis
//                gesichert, der Stop wird auf TP1 nachgezogen (rec.trailStop =
//                rec.target), Status wird "partial", Aufloesung geht weiter.
//   "partial" -> Rest der Position: nachgezogener Stop (jetzt = altes TP1)
//                oder TP2 (rec.target2). Bei Stop-Treffer realisiert die
//                zweite Haelfte trotzdem rec.rr (TP1-Preis), macht also KEINEN
//                Verlust - Gesamt-rMultiple = rec.rr (beide Haelften am
//                TP1-Preis). Bei TP2-Treffer realisiert die zweite Haelfte
//                rec.rr2 - Gesamt-rMultiple = 0.5*rec.rr + 0.5*rec.rr2.
// Records ohne partialExit (kein zweites Level gefunden, oder alte Eintraege
// von vor diesem Feature ohne die neuen Felder) durchlaufen weiterhin exakt
// die alte Einzel-Target-Logik unveraendert - trailStop faellt dafuer via
// Default auf rec.stop zurueck.
// Tiam, 2026-07-24 (Folgefrage nach der TP1/TP2-Einfuehrung, Screenshot mit
// "OFFEN +7.66R" bei unveraendertem, weit entferntem Stop): "hier sehe ich
// zwei oldtime lows und der waere ausgetaggt und koennte der naechste stop
// lose sein also er soll von sich selber lernen" - der Stop blieb bisher bis
// TP1 KOMPLETT fix, selbst wenn TP1 (ein 4H-Level) weit weg liegt und die
// Position laengst tief im Gewinn laeuft, ungeschuetzt. Per AskUserQuestion
// mit Tiam bestaetigt: Nachziehen soll (a) auf derselben feinen 5min-
// Marktstruktur laufen, die eh schon fuer BOS/Sweep benutzt wird (nicht auf
// den groeberen Session-Highs/Lows), und (b) schon AB ENTRY greifen, nicht
// erst ab TP1. Mechanik: jeder neue, bestaetigte Swing in Trade-Richtung
// (Swing-Low bei LONG, Swing-High bei SHORT) auf ltfFull zieht den Stop
// nach - aber NUR wenn das den Stop enger macht (nie lockerer), also
// monoton in Richtung Entry/Gewinn. Laeuft unabhaengig vom TP1/TP2-
// Teilausstieg weiter (composes damit: sobald TP1 erreicht ist, kann die
// Struktur den nachgezogenen Stop nur noch WEITER Richtung TP2 verbessern,
// nie unter den TP1-Preis zurueckfallen).
function realizedR(rec, price) {
  const riskDist = Math.abs(rec.entry - rec.stop); // urspruengliches Risiko bleibt fester Nenner
  if (!riskDist) return 0;
  const moveDist = rec.direction === "LONG" ? price - rec.entry : rec.entry - price;
  return Math.round((moveDist / riskDist) * 100) / 100;
}

function resolveSignals(signalsLog, asset, ltfFull) {
  const oldestTs = ltfFull.length ? ltfFull[0].ts : null;
  for (const rec of signalsLog) {
    if (rec.asset !== asset.symbol) continue;
    if (rec.status !== "open" && rec.status !== "partial") continue;
    // Tiam, 2026-08-13: "ich hätte eher daran gedacht, dass wenn der Trade eine
    // Take-Profit-Ebene erreicht hat, dass dieser neue Punkt als Stop-Linie
    // wäre - weil der Markt verläuft ja nicht immer wunderschön in eine
    // Richtung, so wird man immer einen Trade verlieren."
    //
    // Der Stop bewegt sich ab jetzt NUR noch an erreichten Take-Profit-Ebenen,
    // nicht mehr an jedem 5min-Swing. Damit ist er bis TP1 der urspruengliche
    // Stop und danach exakt TP1 - zwei definierte Zustaende statt eines
    // staendig mitwandernden Wertes.
    //
    // Bewusst deterministisch neu gesetzt statt den gespeicherten Wert
    // weiterzuverwenden: Bestandsdatensaetze tragen noch einen vom alten
    // Struktur-Trail verengten Stop. Wuerde man den behalten, wuerden offene
    // Trades weiterhin nach der abgeschafften Logik sterben.
    rec.trailStop = rec.status === "partial" ? rec.target : rec.stop;

    const entryPseudo = parseTs(etPseudoDateStr(rec.entryTs));
    // BUGFIX 18.12.2026 - zwei Fehler in einer Zeile.
    //
    // (1) DOPPELTE UMRECHNUNG: tp1HitTs wird unten als `c.ts` geschrieben und
    //     ist damit BEREITS Pseudo-Zeit. parseTs(etPseudoDateStr(...)) nochmal
    //     darauf anzuwenden zog den ET-Versatz ein zweites Mal ab, der Scan
    //     begann 4-5 Stunden zu frueh. Fingerabdruck in den Daten: 6 von 40
    //     TP1-Trades hatten resolvedTs VOR tp1HitTs, mit -1,8 bis -5,0 h.
    //     Zum Vergleich: rec.entryTs ist echte UTC und wird oben zu Recht
    //     umgerechnet; rec.fillTs ist wie tp1HitTs ein Kerzen-Zeitstempel und
    //     wurde unten schon immer roh verwendet. Diese Zeile war die Abweichung.
    //
    // (2) UM EINS DANEBEN: der Filter unten nimmt die Kerze AM Startpunkt mit
    //     (`c.ts >= scanFromTs`). Das ist genau die Kerze, auf der TP1 getroffen
    //     wurde - dort hat der Kurs die TP1-Linie per Definition beruehrt, und
    //     weil TP1 ab dann als Stop gilt, loest sie sofort aus. Innerhalb eines
    //     Laufs passiert das nicht, weil nach dem Setzen von tp1HitTs ein
    //     `continue` zur NAECHSTEN Kerze geht. Beim Neu-Scan in einem spaeteren
    //     Lauf fehlte dieser Schritt. Das +1 holt ihn nach: jeder Versatz
    //     unterhalb des Kerzenabstands wirkt gleich, 1 ms ist der kleinste.
    //
    // Gemessen ueber alle 40 TP1-Trades, Abweichung vom gebuchten Wert:
    //     parseTs(etPseudo(tp1HitTs))  +0,89 R    TP2 in  2 von 40
    //     rec.tp1HitTs                 -0,32 R    TP2 in  0 von 40   <- nur (1)
    //     rec.tp1HitTs + 1             +2,72 R    TP2 in  6 von 40   <- beides
    // Nur (1) zu beheben haette es schlechter gemacht, nicht besser.
    const scanFromTs = rec.status === "partial" && rec.tp1HitTs
      ? rec.tp1HitTs + 1
      : (rec.fillTs || entryPseudo);
    let candles = ltfFull.filter((c) => c.ts >= scanFromTs);

    // ------------------------------------------------------------------
    // FUELLPRUEFUNG - Tiam, 2026-09-05, erkannt aus einem Chart-Screenshot:
    // "das stimmt gar ned mal, es ist falsch platziert."
    //
    // Bis hierher galt ein Trade in dem Moment als eroeffnet, in dem er
    // geloggt wurde - OHNE zu pruefen, ob der Markt den Einstiegspreis je
    // erreicht hat. `rec.entry` ist aber ein GEPLANTES Niveau (die Zone),
    // keine Ausfuehrung. War der Kurs schon durchgelaufen, traf die erste
    // gescannte Kerze sofort das Ziel und buchte einen Gewinn, den es nie
    // zu holen gab.
    //
    // Nachgemessen an echten Kursdaten: 12 von 30 pruefbaren Trades waren
    // NIE fuellbar, und genau diese trugen +11,61R. Die 18 echt handelbaren
    // ergaben -2,27R. Der gesamte ausgewiesene Vorsprung war ein Artefakt.
    //
    // Verstaerkt wurde das durch das Log-Fenster (15-17 Wien): ein Setup von
    // 14:50 wird erst um 16:26 eingetragen - die Bewegung ist dann oft vorbei.
    // ------------------------------------------------------------------
    if (rec.status === "open" && !rec.fillTs) {
      // LONG: Kauflimit an der Zone fuellt, wenn der Kurs bis dorthin faellt.
      // Steht er schon darunter, ist die erste Kerze ohnehin ein Treffer.
      const trifft = (c) => (rec.direction === "LONG" ? c.low <= rec.entry : c.high >= rec.entry);
      const frist = entryPseudo + FILL_WINDOW_H * 3600000;
      const idx = candles.findIndex((c) => c.ts <= frist && trifft(c));
      if (idx === -1) {
        // Nur dann endgueltig verwerfen, wenn wir Kerzen BIS UEBER die Frist
        // hinaus haben - sonst wuerde eine blosse Datenluecke einen gueltigen
        // Trade toeten.
        if (candles.some((c) => c.ts > frist)) {
          rec.status = "unfilled"; rec.rMultiple = 0; rec.resolvedTs = frist;
        }
        continue;   // sonst: bleibt schwebend, naechster Lauf schaut erneut
      }
      const fk = candles[idx];
      rec.fillTs = fk.ts;
      // Auf der Fuell-Kerze selbst NUR den Stop pruefen, niemals das Ziel:
      // welche Seite innerhalb dieser 5 Minuten zuerst beruehrt wurde, ist
      // aus einer OHLC-Kerze nicht ableitbar. Genau diese Optimismus-Annahme
      // hat den Phantom-Fehler erzeugt - im Zweifel gegen den Trade werten.
      const stopAufFuellkerze = rec.direction === "LONG" ? fk.low <= rec.stop : fk.high >= rec.stop;
      if (stopAufFuellkerze) {
        rec.status = "loss"; rec.resolvedTs = fk.ts;
        rec.rMultiple = realizedR(rec, rec.stop); rec.exitPrice = rec.stop;
        continue;
      }
      candles = candles.slice(idx + 1);
    }

    // Der frueher hier stehende Struktur-Nachzug (Stop wandert bei jedem
    // bestaetigten 5min-Swing mit) ist am 2026-08-13 ENTFERNT worden. Die
    // Gegenrechnung an echten Kursdaten ueber 39 abgeschlossene Trades hatte
    // gezeigt: er kostete rund 16,8R, weil er Gewinner halbierte und Trades,
    // die ihr Ziel erreicht haetten, in kleine Verluste verwandelte. Auf dem
    // 5min-Chart entsteht staendig ein neues Zwischentief - der Stop rueckte
    // damit heran, bevor der Trade ueberhaupt Luft hatte.
    for (const c of candles) {
      if (rec.status === "open") {
        const hitStop = rec.direction === "LONG" ? c.low <= rec.trailStop : c.high >= rec.trailStop;
        const hitTp1 = rec.direction === "LONG" ? c.high >= rec.target : c.low <= rec.target;
        if (hitStop) {
          // Der nachgezogene Stop kann durch Struktur-Trailing laengst besser
          // als der urspruengliche sein - "Stop getroffen" ist dann kein
          // klassischer -1R-Verlust mehr, sondern realisiert genau das, was
          // die Struktur bis hierhin gesichert hat (kann 0 oder positiv sein).
          rec.status = "loss"; rec.resolvedTs = c.ts; rec.rMultiple = realizedR(rec, rec.trailStop);
          rec.exitPrice = rec.trailStop;
          if (rec.rMultiple >= 0) rec.status = "win";
          break;
        }
        if (hitTp1) {
          if (!rec.partialExit) {
            rec.status = "win"; rec.resolvedTs = c.ts; rec.rMultiple = rec.rr;
            rec.exitPrice = rec.target;
            break;
          }
          rec.status = "partial";
          rec.tp1HitTs = c.ts;
          // TP1 erreicht -> ab jetzt ist TP1 die Stop-Linie. Der Rest der
          // Position kann nun nicht mehr schlechter als TP1 enden.
          rec.trailStop = rec.target;
          continue; // im selben Durchlauf weiterscannen (jetzt als "partial")
        }
      } else {
        // status === "partial": Rest der Position gegen nachgezogenen Stop / TP2
        const hitTrail = rec.direction === "LONG" ? c.low <= rec.trailStop : c.high >= rec.trailStop;
        const hitTp2 = rec.direction === "LONG" ? c.high >= rec.target2 : c.low <= rec.target2;
        if (hitTrail) {
          // zweite Haelfte realisiert, was der (ggf. durch Struktur ueber TP1
          // hinaus verbesserte) nachgezogene Stop tatsaechlich hergibt.
          rec.status = "win"; rec.resolvedTs = c.ts;
          rec.rMultiple = Math.round((0.5 * rec.rr + 0.5 * realizedR(rec, rec.trailStop)) * 100) / 100;
          rec.exitPrice = rec.trailStop;
          break;
        }
        if (hitTp2) {
          rec.status = "win"; rec.resolvedTs = c.ts; rec.rMultiple = Math.round((0.5 * rec.rr + 0.5 * rec.rr2) * 100) / 100;
          rec.exitPrice = rec.target2;
          break;
        }
      }
    }
    if ((rec.status === "open" || rec.status === "partial") && oldestTs !== null && scanFromTs < oldestTs) {
      const ageDays = (Date.now() - rec.entryTs) / 86400000;
      if (ageDays > STALE_DAYS) rec.status = "stale";
    }
  }
}

// Tiam will ausserhalb des Handelsfensters nicht "nichts sehen", sondern
// konkret erkennen, ob ein offener Paper-Trade gerade in die richtige
// Richtung laeuft ("schaut ob der Trade wirklich in die richtige Richtung
// geht") - nicht erst beim finalen Win/Loss. unrealizedR druckt den
// aktuellen Fortschritt in R-Vielfachen aus (Distanz Entry->aktueller Preis
// relativ zur Distanz Entry->Stop, Richtung beruecksichtigt): positiv =
// Richtung Target, negativ = Richtung Stop.
// Tiam, 2026-08-06: "lernt er eh von sich selber? [...] er soll alles
// analysieren und kritisieren warum das bei trade nicht gepasst hat. sei es
// der stop loss sei es der take profit, sei es die position entry, sei es die
// analyse dieses trades selbst."
//
// Ehrliche Ausgangslage: die Engine hat bis hierhin NICHTS von selbst gelernt
// - jede Regelaenderung kam von Hand. Dieser Block ist der erste Schritt
// dahin: fuer jeden ABGESCHLOSSENEN Trade wird aus den echten Kerzen
// rekonstruiert, was nach dem Entry wirklich passiert ist, und daraus eine
// Kritik in vier Dimensionen abgeleitet (Stop / Ziel / Entry / Analyse).
//
// Bewusst NICHT automatisch nachjustiert: bei aktuell ~30 Trades waere jede
// automatische Parameteranpassung statistisch Rauschen-Anpassung. Die
// Obduktion liefert Belege, die Regelentscheidung trifft Tiam (so mit ihm
// per AskUserQuestion abgestimmt).
const POSTMORTEM_LOOKFORWARD_H = 48;   // wie weit nach der Aufloesung noch geschaut wird
const POSTMORTEM_ENTRY_WINDOW_H = 2;   // Fenster fuer "haette es kurz danach einen besseren Kurs gegeben?"

function computePostmortem(rec, ltfFull, adr) {
  if (!rec.resolvedTs || !rec.entry || !rec.stop) return null;
  // Nicht ausgefuehrte Signale haben keinen Verlauf, den man obduzieren
  // koennte - es gab nie eine Position.
  if (rec.status === "unfilled") return null;
  // Ab der TATSAECHLICHEN Ausfuehrung messen, nicht ab dem Zeitpunkt, an dem
  // das Signal geloggt wurde. Sonst wandert Kursbewegung in die Obduktion,
  // die vor dem Einstieg lag (Phantom-Fuellungs-Fund 2026-09-05).
  const entryPseudo = rec.fillTs || parseTs(etPseudoDateStr(rec.entryTs));
  const risk = Math.abs(rec.entry - rec.stop);
  if (!risk) return null;
  const long = rec.direction === "LONG";
  // Vorzeichenbehaftete Bewegung in R: positiv = Richtung Ziel.
  const toR = (price) => (long ? price - rec.entry : rec.entry - price) / risk;

  const during = ltfFull.filter((c) => c.ts >= entryPseudo && c.ts <= rec.resolvedTs);
  const after = ltfFull.filter((c) => c.ts > rec.resolvedTs
    && c.ts <= rec.resolvedTs + POSTMORTEM_LOOKFORWARD_H * 3600000);
  // Ohne Kerzen im Trade-Fenster laesst sich nichts rekonstruieren (Trade
  // aelter als die vorgehaltene 5min-Historie) - dann lieber gar keine
  // Obduktion als eine aus Luecken geratene.
  if (during.length === 0) return null;

  // Beste/schlechteste Auslenkung waehrend des Trades, in R.
  const mfe = Math.max(...during.map((c) => toR(long ? c.high : c.low)));
  const mae = Math.min(...during.map((c) => toR(long ? c.low : c.high)));
  const targetR = toR(rec.target);
  // Wie weit ist der Preis dem Ziel entgegengekommen (0-100%)?
  const towardTargetPct = targetR > 0 ? Math.max(0, Math.min(100, (mfe / targetR) * 100)) : null;

  const pm = {
    holdHours: Math.round(((rec.resolvedTs - entryPseudo) / 3600000) * 10) / 10,
    mfeR: Math.round(mfe * 100) / 100,
    maeR: Math.round(mae * 100) / 100,
    towardTargetPct: towardTargetPct === null ? null : Math.round(towardTargetPct),
    stopDistAdr: adr ? Math.round((risk / adr) * 100) / 100 : null,
    targetDistAdr: adr ? Math.round((Math.abs(rec.target - rec.entry) / adr) * 100) / 100 : null,
    findings: [],
  };

  const isLoss = rec.status === "loss" || (typeof rec.rMultiple === "number" && rec.rMultiple < 0);
  // Vorzeichen sauber setzen - sonst entsteht bei negativen Werten "+-0.2R".
  const sr = (x) => `${x >= 0 ? "+" : ""}${x.toFixed(1)}R`;

  // --- 1) STOP-KRITIK -------------------------------------------------
  // Kernfrage bei einem Verlust: war die These falsch, oder war nur der Stop
  // zu eng? Messbar daran, ob der Preis NACH dem Stop-Out doch noch das
  // urspruengliche Ziel erreicht hat.
  if (isLoss && after.length > 0) {
    const reachedTargetAfter = after.some((c) => (long ? c.high >= rec.target : c.low <= rec.target));
    const bestAfterR = Math.max(...after.map((c) => toR(long ? c.high : c.low)));
    if (reachedTargetAfter) {
      pm.findings.push({
        area: "Stop-Loss", verdict: "zu eng",
        text: `Der Preis hat das urspruengliche Ziel nach dem Stop-Out doch noch erreicht `
          + `(innerhalb ${POSTMORTEM_LOOKFORWARD_H}h). Die Richtungs-These war also richtig - `
          + `nur der Stop lag im Rauschbereich und wurde vorher abgeraeumt.`,
      });
    } else if (bestAfterR > 1) {
      pm.findings.push({
        area: "Stop-Loss", verdict: "vermutlich zu eng",
        text: `Nach dem Stop-Out lief der Preis noch bis ${sr(bestAfterR)} in Zielrichtung, `
          + `ohne das Ziel ganz zu erreichen. Ein etwas weiterer Stop haette den Trade zumindest gerettet.`,
      });
    } else {
      pm.findings.push({
        area: "Stop-Loss", verdict: "in Ordnung",
        text: `Der Preis ist auch nach dem Stop-Out nicht mehr sinnvoll in Zielrichtung gelaufen `
          + `(max ${sr(bestAfterR)}). Der Stop war nicht das Problem - die Richtung war falsch.`,
      });
    }
  }
  if (!isLoss && mae < -0.7) {
    pm.findings.push({
      area: "Stop-Loss", verdict: "knapp",
      text: `Gewonnen, aber der Trade lag zwischenzeitlich ${sr(mae)} im Minus - `
        + `es fehlte wenig zum Stop-Out. Kein Fehler, aber knapper als es aussieht.`,
    });
  }

  // --- 2) ZIEL-KRITIK -------------------------------------------------
  if (isLoss && pm.towardTargetPct !== null) {
    if (pm.towardTargetPct < 25) {
      pm.findings.push({
        area: "Take-Profit", verdict: "nicht ursaechlich",
        text: `Der Preis kam dem Ziel nur ${pm.towardTargetPct}% entgegen (max ${sr(mfe)}). `
          + `Der Trade ist nicht am zu weiten Ziel gescheitert, sondern lief von Anfang an in die falsche Richtung.`,
      });
    } else if (pm.towardTargetPct >= 60) {
      pm.findings.push({
        area: "Take-Profit", verdict: "zu weit",
        text: `Der Preis lief ${pm.towardTargetPct}% der Zielstrecke (max ${sr(mfe)}) und drehte dann. `
          + `Ein naeheres Teilziel bzw. ein frueherer Teilausstieg haette diesen Trade in einen Gewinn verwandelt.`,
      });
    }
  }
  if (!isLoss && after.length > 0) {
    const bestAfterR = Math.max(...after.map((c) => toR(long ? c.high : c.low)));
    if (bestAfterR > targetR * 2) {
      pm.findings.push({
        area: "Take-Profit", verdict: "zu konservativ",
        text: `Gewonnen bei ${sr(targetR)}, der Preis lief danach aber noch bis `
          + `${sr(bestAfterR)} weiter. Hier lag deutlich mehr drin.`,
      });
    }
  }

  // --- 3) ENTRY-KRITIK ------------------------------------------------
  // Gab es kurz nach dem Einstieg einen spuerbar besseren Kurs, der den Stop
  // noch nicht verletzt haette? Dann war der Einstieg zu frueh/zu teuer.
  const entryWindow = during.filter((c) => c.ts <= entryPseudo + POSTMORTEM_ENTRY_WINDOW_H * 3600000);
  if (entryWindow.length > 1) {
    const bestPrice = long
      ? Math.min(...entryWindow.map((c) => c.low))
      : Math.max(...entryWindow.map((c) => c.high));
    const stopViolated = long ? bestPrice <= rec.stop : bestPrice >= rec.stop;
    const betterByR = Math.abs(bestPrice - rec.entry) / risk;
    if (!stopViolated && betterByR > 0.4) {
      pm.findings.push({
        area: "Entry", verdict: "zu frueh",
        text: `Innerhalb von ${POSTMORTEM_ENTRY_WINDOW_H}h nach dem Einstieg gab es einen um `
          + `${betterByR.toFixed(1)}R besseren Kurs, ohne dass der Stop verletzt worden waere. `
          + `Ein Warten auf ein tieferes Retracement in die Zone haette Risiko gespart.`,
      });
    }
  }

  // --- 4) KRITIK AN DER ANALYSE SELBST --------------------------------
  // Hat sich die Richtungs-These ueberhaupt bestaetigt - unabhaengig von
  // Stop und Ziel? Gemessen an der Netto-Bewegung ueber das gesamte
  // Beobachtungsfenster (Trade + Nachlauf).
  const wholeWindow = during.concat(after);
  if (wholeWindow.length > 0) {
    const netR = toR(wholeWindow[wholeWindow.length - 1].close);
    if (isLoss && netR < -1) {
      pm.findings.push({
        area: "Analyse", verdict: "These war falsch",
        text: `Auch ${POSTMORTEM_LOOKFORWARD_H}h spaeter steht der Preis ${sr(netR)} gegen die `
          + `Trade-Richtung. Das war keine Ausfuehrungsfrage - Bias/Sweep/Bestaetigung haben hier `
          + `das Falsche angezeigt.`,
      });
    } else if (isLoss && netR > 0.5) {
      pm.findings.push({
        area: "Analyse", verdict: "These war richtig",
        text: `Die Richtung stimmte am Ende (${sr(netR)} netto) - `
          + `verloren wurde dieser Trade an der Ausfuehrung (Stop/Timing), nicht an der Analyse.`,
      });
    }
  }

  pm.summary = pm.findings.length
    ? pm.findings.map((f) => `${f.area}: ${f.verdict}`).join(" · ")
    : "Keine auffaellige Schwachstelle gefunden.";
  return pm;
}

function unrealizedR(rec, currentPrice) {
  if ((rec.status !== "open" && rec.status !== "partial") || currentPrice == null) return null;
  // Noch nicht ausgefuehrt = es gibt keine Position, also auch keinen
  // Zwischenstand. Ein Wert waere hier frei erfunden.
  if (rec.status === "open" && !rec.fillTs) return null;
  const riskDist = Math.abs(rec.entry - rec.stop);
  if (!riskDist) return null;
  const moveDist = rec.direction === "LONG" ? currentPrice - rec.entry : rec.entry - currentPrice;
  return Math.round((moveDist / riskDist) * 100) / 100;
}

// Loggt ein neues Paper-Trade-Signal im Moment, wo ENTRY erstmals wahr wird
// (rising edge - dieselbe wasEntry/isEntry-Pruefung wie beim ntfy-Alert, also
// ein Log-Eintrag pro Episode, nicht einer pro 5-15-Minuten-Lauf solange das
// Signal aktiv bleibt).
// Tiam, 2026-08-10: Ohne diesen Schnappschuss laeuft die gesamte Selbst-
// Validierung ins Leere. Die Regeln R9/R10/R11 sind bewusst nicht blockierend,
// weil erst GEMESSEN werden soll, ob "Bias stimmt mit Daily ueberein" o.ae.
// tatsaechlich mit Gewinnen korreliert. Diese Messung passiert aber erst
// Wochen spaeter, wenn der Trade aufgeloest ist - und zu dem Zeitpunkt ist der
// Marktzustand vom Einstiegsmoment laengst weg. Wird der Regelstatus nicht
// JETZT mitgeschrieben, laesst er sich nie mehr rekonstruieren.
// Bewusst nur `id -> status` (kompakt), plus die beiden Bias-Werte, weil man
// die fuer die Auswertung braucht und sie sonst nirgends persistiert sind.
function ruleSnapshot(ruleCheck) {
  if (!Array.isArray(ruleCheck)) return null;
  const out = {};
  for (const r of ruleCheck) out[r.id] = r.status;
  return out;
}

// Widersprechen sich die Zeitrahmen? Nur ein ausdrueckliches "verletzt" zaehlt -
// "unbekannt" heisst, die Daten fehlten, und darf keinen Trade blockieren.
function hatZeitrahmenKonflikt(ruleCheck) {
  if (!Array.isArray(ruleCheck)) return false;
  const st = (id) => {
    const r = ruleCheck.find((x) => x.id === id);
    return r ? r.status : null;
  };
  return st("R9-daily-bias") === "verletzt" || st("R10-htf-vorrang") === "verletzt";
}

function logNewSignal(signalsLog, asset, sig, ann, firedAtTs, ruleCheck, dailyBias, weeklyTrend, tuningAktiv, beobachtung) {
  signalsLog.push({
    id: `${asset.symbol}-${firedAtTs}`,
    asset: asset.symbol,
    direction: sig.bias === "bullish" ? "LONG" : "SHORT",
    entryTs: firedAtTs,
    entry: sig.entry, stop: sig.stop, target: sig.target, rr: sig.rr,
    target2: sig.target2 ?? null, rr2: sig.rr2 ?? null, partialExit: !!sig.partialExit,
    trailStop: sig.stop, tp1HitTs: null,
    bias: sig.bias,
    sweepType: ann.sweep ? ann.sweep.type : null,
    confirmationKind: ann.confirmation ? ann.confirmation.kind : null,
    zoneKind: ann.zoneKind,
    // Marktzustand + Regelurteil zum EINSTIEGSZEITPUNKT festhalten (siehe
    // Kommentar ueber ruleSnapshot) - Grundlage der spaeteren Auswertung.
    rules: ruleSnapshot(ruleCheck),
    // Tiams Frage "wie viele Regeln muessen es denn sein?" - siehe
    // confluenceScore() in tjr_rules.js. Zaehlt nur die QUALITAETS-Regeln,
    // nicht die Setup-Vorbedingungen (die sind bei jedem Trade erfuellt).
    confluence: confluenceScore(ruleCheck),
    // Welche justierbaren Werte beim EINSTIEG aktiv waren. Grundlage der
    // Selbstjustierung: nur so laesst sich spaeter vergleichen, ob ein Wert
    // tatsaechlich bessere Ergebnisse gebracht hat als ein anderer.
    tuningAtEntry: tuningAktiv ? { ...tuningAktiv } : null,
    dailyBiasAtEntry: dailyBias && dailyBias.bias ? dailyBias.bias : null,
    weeklyBiasAtEntry: weeklyTrend && weeklyTrend.structureBias ? weeklyTrend.structureBias : null,
    // fillTs = wann der Markt den Einstiegspreis TATSAECHLICH gehandelt hat.
    // null = noch nicht ausgefuehrt, der Trade ist bis dahin nur ein Plan.
    // fuellGeprueft markiert diesen Datensatz als bereits nach der neuen
    // Logik entstanden, damit die einmalige Neuberechnung ihn nicht anfasst.
    // Tiam, 2026-09-16: wie tief im Discount/Premium wurde eingestiegen?
    // 0 = an der Mitte, 1 = am Sweep-Extrem. Beantwortet spaeter seine Frage,
    // ob ein tieferer Einstieg tatsaechlich mehr bringt. Nur Messung.
    zonentiefe: typeof sig.zonentiefe === "number" ? sig.zonentiefe : null,
    // sofortEinstieg (engine.js): der Einstiegspreis IST der aktuelle Kurs.
    // Dann ist der Trade in diesem Moment ausgefuehrt - eine weitere Fuellkerze
    // zu verlangen hiesse, auf einen Preis zu warten, an dem wir schon sind.
    // fillTs muss in der KERZEN-Zeitbasis stehen (Pseudo-Zeit), nicht in echter
    // Epoche - sonst vergleicht resolveSignals() zwei verschiedene Uhren.
    fillTs: sig.sofortEinstieg ? parseTs(etPseudoDateStr(Date.now())) : null,
    fuellGeprueft: true,
    // beobachtung = ausserhalb von TJRs Handelsfenster erkannt und nur zu
    // MESSZWECKEN mitgeschrieben. Tiam, 2026-09-08: bei ~5 verwertbaren
    // Trades pro Woche haette ein belastbares Urteil ueber acht Monate
    // gedauert - die Signale entstehen ja, sie wurden nur weggeworfen.
    // Diese Datensaetze zaehlen NIE in die offizielle Bilanz und loesen
    // weder Benachrichtigung noch Doppelpositions-Sperre aus.
    beobachtung: !!beobachtung,
    // Seit 2026-10-01 gibt es zwei Gruende, warum etwas nur beobachtet wird:
    // ausserhalb des Handelsfensters ODER Zeitrahmen-Konflikt. Ohne diese
    // Unterscheidung liessen sich die beiden Gruppen spaeter nicht trennen -
    // und gerade die Konflikt-Gruppe ist die interessante.
    beobachtungGrund: typeof beobachtung === "string" ? beobachtung : null,
    // Aus welchem Raster stammt das Signal: "5m" (Standard) oder "15m"
    // (Rueckfall, Bootcamp Day 35). Macht beide Gruppen getrennt auswertbar.
    signalTf: sig.signalTf || "5m",
    // Umfeld zum Einstiegszeitpunkt - reine Beobachtung, siehe Kommentar bei
    // umfeldFuerSignal(). Hat auf dieses Signal keinerlei Einfluss gehabt.
    umfeld: umfeldFuerSignal(asset.symbol, firedAtTs),
    status: "open", resolvedTs: null, rMultiple: null,
  });
}

// ---------------------------------------------------------------------------
// EINMALIGE NEUBERECHNUNG der Altbestaende nach dem Phantom-Fuellungs-Fund.
// Tiams Entscheidung 2026-09-05: "Neu rechnen, wo Daten da sind."
//
// Jeder Datensatz wird genau einmal angefasst (`fuellGeprueft`), danach nie
// wieder - die Funktion ist damit gefahrlos idempotent, auch wenn der Lauf
// alle paar Minuten startet.
//
// Trades, die aelter sind als die vorgehaltene 5min-Historie, lassen sich
// NICHT ehrlich nachrechnen. Sie werden als `unzuverlaessig` markiert und aus
// allen Kennzahlen genommen, statt sie zu raten oder stillschweigend zu
// behalten. Genau deshalb gibt es ab jetzt das Kerzen-Archiv.
// ---------------------------------------------------------------------------
function einmaligeFuellNeuberechnung(signalsLog, asset, ltfFull) {
  // OHNE Kerzen NICHTS anfassen. Sonst wuerde ein einzelner fehlgeschlagener
  // Datenabruf alle Trades dieses Assets dauerhaft als "unzuverlaessig"
  // brandmarken - und `fuellGeprueft` macht das unumkehrbar. Eine vorueber-
  // gehende Netzstoerung darf keine Historie vernichten.
  if (!ltfFull || !ltfFull.length) return;
  const oldestTs = ltfFull[0].ts;
  let neuGerechnet = 0, markiert = 0;
  for (const rec of signalsLog) {
    if (rec.asset !== asset.symbol || rec.fuellGeprueft) continue;
    const entryPseudo = parseTs(etPseudoDateStr(rec.entryTs));
    rec.fuellGeprueft = true;
    if (entryPseudo < oldestTs) {
      rec.unzuverlaessig = true;   // vor der Korrektur entstanden, nicht nachrechenbar
      markiert++;
      continue;
    }
    // Auf Anfang zuruecksetzen und von resolveSignals ehrlich neu aufloesen
    // lassen. Die Obduktion muss mit weg - sie beschreibt sonst einen Verlauf,
    // den es nach der Korrektur so nicht mehr gibt.
    rec.status = "open";
    rec.fillTs = null; rec.resolvedTs = null; rec.rMultiple = null;
    rec.exitPrice = null; rec.tp1HitTs = null; rec.trailStop = rec.stop;
    delete rec.postmortem;
    delete rec.unrealizedR;
    neuGerechnet++;
  }
  if (neuGerechnet || markiert) {
    console.log(`  Fuellpruefung ${asset.symbol}: ${neuGerechnet} neu gerechnet, ${markiert} als unzuverlaessig markiert`);
  }
}

// Tiam tradet 15:00-17:00 Wiener Zeit (NY-Session, siehe README/Cron-
// Kommentar) UND seit 2026-07-15 zusaetzlich 09:00-10:00 Wiener Zeit
// (London-Session). Quelle: TJRs eigenes verbatim Execution-Checklist im
// 5h "Beginners Guide"-Video ("2: times to trade: ny session 9:50-10:30
// (forex 8:00am-10:00am) london session 3am-4am", sein Chart lief auf
// (UTC-5) New York = ET). ET->Wien ist ganzjaehrig ~+6h (beide Zonen haben
// DST, die Umstellungstermine liegen nur wenige Tage auseinander, siehe
// [[project_tjr_live_data]]): NY-Futures 9:50-10:30 ET ~ 15:50-16:30 Wien
// (liegt schon im bestehenden Fenster), Forex-NY 8-10am ET ~ 14-16 Wien
// (ueberlappt das bestehende Fenster, kein neues Fenster noetig), London
// 3-4am ET ~ 9-10 Wien (KOMPLETT NEU, bisher nicht ueberwacht - siehe
// project_tjr_strategy Memory "Update 2026-07-15").
// Nutzt Intl mit timeZone "Europe/Vienna" statt eines festen UTC-Offsets,
// damit der Sommer-/Winterzeit-Wechsel automatisch mitgeht (im Sommer ist
// Wien UTC+2, im Winter UTC+1 — ein fixer Offset waere im Winter falsch).
function isViennaTradingWindow(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Europe/Vienna", hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(date);
  const hour = Number(parts.find((p) => p.type === "hour").value);
  const minute = Number(parts.find((p) => p.type === "minute").value);
  const mins = hour * 60 + minute;
  const inLondonWindow = mins >= 9 * 60 && mins < 10 * 60; // 09:00-09:59 Wien
  const inNyWindow = mins >= 15 * 60 && mins < 17 * 60; // 15:00-16:59 Wien
  return inLondonWindow || inNyWindow;
}

// Fuer die Dashboard-Anzeige: welche der beiden Sessions ist gerade aktiv
// (oder keine). Getrennt von isViennaTradingWindow(), damit die Alert-/
// Log-Logik unangetastet bleibt und nur die Anzeige das Label bekommt.
function activeTradingSessionLabel(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Europe/Vienna", hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(date);
  const hour = Number(parts.find((p) => p.type === "hour").value);
  const minute = Number(parts.find((p) => p.type === "minute").value);
  const mins = hour * 60 + minute;
  if (mins >= 9 * 60 && mins < 10 * 60) return "London";
  if (mins >= 15 * 60 && mins < 17 * 60) return "NY";
  return null;
}

// Kalendertag in Wiener Zeit als YYYY-MM-DD (fuer session_log.json - ein
// Eintrag pro Handelstag, unabhaengig von UTC-Tagesgrenze).
function viennaDateStr(date = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Vienna" }).format(date);
}

// Push-Benachrichtigung ueber ntfy.sh (kein Account noetig, nur ein geheimer
// Themenname).
//
// Tiam, 2026-09-08: "ich will auch vllt mal so benachrichtungen bekommen das
// gerade ein signal da ist bzw die KI ein Trade geoeffnet hat." Auf Nachfrage
// hat er sich fuer **"wenn ein Trade wirklich eroeffnet ist"** entschieden.
//
// Das ist seit der Fuellpruefung ein echter Unterschied: frueher meldete diese
// Funktion beim blossen ERKENNEN eines Setups. 8 von 82 Signalen kamen aber
// nie zur Ausfuehrung - er haette also regelmaessig Trades gemeldet bekommen,
// die es nie gab. Jetzt wird erst gemeldet, wenn der Markt den Einstiegspreis
// tatsaechlich gehandelt hat (rec.fillTs gesetzt).
//
// Wie lange nach der Fuellung eine Meldung noch sinnvoll ist. Alles Aeltere
// wird stumm abgehakt - siehe Begruendung an der Aufrufstelle.
const ALERT_MAX_ALTER_MIN = 60;

// Tiam, 2026-09-09: "und ich bekomme keine benanchrichtung !!!" - berechtigt.
// Seit dem Scharfschalten wurde KEIN einziger echter Trade eroeffnet, weil
// praktisch alle Setups ausserhalb des Log-Fensters entstehen. Die Meldung
// war technisch korrekt und praktisch nutzlos. Auf seine Entscheidung hin
// werden ab jetzt AUCH Beobachtungen gemeldet - deutlich gekennzeichnet und
// mit leiserer Prioritaet, weil sie rund sieben Mal taeglich kommen, auch
// nachts. Sie bleiben trotzdem aus JEDER Kennzahl draussen.
async function sendNtfyFuellung(asset, rec) {
  if (!NTFY_TOPIC) return;
  const crv = typeof rec.rr === "number" ? rec.rr.toFixed(2) : "?";
  const beob = !!rec.beobachtung;
  // Tiam, 2026-10-01: "wenn halt wirklich signale sind, dann meldungen".
  // Die Zahl der Meldungen regelt seit heute die Konflikt-Regel (gemessen:
  // 2,8 -> 1,7 pro Meldetag, 31 von 57 Werktagen ganz still). Hier geht es
  // deshalb nicht ums Weglassen, sondern darum, dass eine Meldung ohne
  // Nachschauen beurteilbar ist - frueher stand die Position nicht drin.
  const zielQuelle = rec.rules && rec.rules["R1-key-levels"] === "ok"
    ? "echtes Key-Level" : "gerechnet";
  const zeilen = [
    `${rec.direction} ${asset.display}`,
    `Einstieg ${rec.entry}`,
    `Stop     ${rec.stop}`,
    `Ziel     ${rec.target}  (${zielQuelle})`,
    `CRV      ${crv}`,
    `Raster   ${rec.signalTf || "5m"}`,
  ];
  if (rec.confluence && typeof rec.confluence.erfuellt === "number") {
    zeilen.push(`Regeln   ${rec.confluence.erfuellt} von ${rec.confluence.bewertbar} erfuellt`);
  }
  if (beob) zeilen.unshift("Ausserhalb der Handelszeit - kein echter Trade.", "");
  try {
    await fetch(`https://ntfy.sh/${encodeURIComponent(NTFY_TOPIC)}`, {
      method: "POST",
      signal: AbortSignal.timeout(15000),
      headers: {
        Title: beob
          ? `Beobachtung: ${asset.name} ${rec.direction}`
          : `Trade eroeffnet: ${asset.name} ${rec.direction}`,
        Priority: beob ? "default" : "high",
        Tags: rec.direction === "LONG" ? "chart_with_upwards_trend" : "chart_with_downwards_trend",
        // Antippen der Meldung oeffnet direkt das Dashboard, statt dass Tiam
        // erst die Adresse suchen muss.
        Click: "https://tiamghaffari-dev.github.io/tjr-dashboard/",
      },
      body: zeilen.join("\n"),
    });
    console.log(`ALERT gesendet (${beob ? "Beobachtung" : "Fuellung"}): ${asset.name} ${rec.direction}`);
  } catch (e) {
    console.error(`ntfy-Benachrichtigung fehlgeschlagen fuer ${asset.name}:`, e.message || e);
  }
}

// ---------------------------------------------------------------------------
// ERGEBNIS-MELDUNG (16.11.2026)
//
// Tiam: "Ich bekomme schon immer eine Benachrichtigung, dass es einen Trade
// gibt. Perfekt. Aber ich wuerde auch gerne dann eine Benachrichtigung
// bekommen, was daraus passiert ist, ob es ein Profit geworden ist, ob es ein
// Lose ist. Weil ich muss immer selber nachschauen, das ist nach einer Zeit
// ein bisschen bloed." Und: "vielleicht ein anderes Icon, wenn positiv oder
// negativ ausgefallen ist, damit ich es direkt erkennen kann, ohne es
// nachzulesen."
//
// Das Icon ist bei ntfy der Tags-Header. Die Eroeffnungsmeldung nutzt die
// beiden Trendpfeile; fuer Ergebnisse kommen deshalb bewusst ganz andere
// Zeichen, die man im Sperrbildschirm nicht verwechseln kann:
//      Gewinn  white_check_mark   gruener Haken
//      Verlust x                  rotes Kreuz
//      Null    heavy_minus_sign   Strich
//
// Gemessen am bisherigen Bestand waeren das 2,1 Meldungen je Meldetag - also
// etwa so viele wie die Eroeffnungen. Nicht gemeldet wird "unfilled": dort
// wurde nie ein Trade eroeffnet, Tiam hat dazu auch nie eine Eroeffnungs-
// meldung bekommen, eine Ergebnismeldung waere die Antwort auf eine Frage,
// die nie gestellt wurde.
//
// Grosszuegiger als bei der Eroeffnung, weil ein Ergebnis auch dann noch
// interessiert, wenn es ein paar Stunden alt ist - und weil vier von 102
// Altdatensaetzen eine um Stunden verschobene resolvedTs tragen (siehe den
// Befund zur doppelten Zeitumrechnung in resolveSignals).
const ERGEBNIS_MAX_ALTER_MIN = 360;

// Laufende Bilanz fuer die Fusszeile der Meldung. Dieselbe Auswahl wie
// ueberall sonst: keine Beobachtungen, keine als unzuverlaessig markierten
// Altdatensaetze, nur abgeschlossene Trades.
function bilanzKurz(signalsLog) {
  const s = signalsLog.filter((r) => !r.beobachtung && !r.unzuverlaessig
    && typeof r.rMultiple === "number"
    && r.status !== "unfilled" && r.status !== "open" && r.status !== "partial");
  if (!s.length) return null;
  const summe = s.reduce((a, r) => a + r.rMultiple, 0);
  const treffer = s.filter((r) => r.rMultiple > 0).length;
  return { anzahl: s.length, treffer: Math.round((100 * treffer) / s.length), summe };
}

function dezimal(x, n) {
  if (typeof x !== "number" || !isFinite(x)) return "?";
  return x.toFixed(n).replace(".", ",");
}

// Preise haben je nach Wert voellig verschiedene Groessenordnungen
// (GBP/USD 1,31 gegen Bitcoin 76.000). Feste Nachkommastellen waeren bei dem
// einen unlesbar und bei dem anderen falsch.
function preis(x) {
  if (typeof x !== "number" || !isFinite(x)) return "?";
  const n = Math.abs(x) >= 1000 ? 2 : Math.abs(x) >= 10 ? 2 : 4;
  return x.toFixed(n).replace(".", ",");
}

function ausstiegsGrund(rec) {
  const istGewinn = typeof rec.rMultiple === "number" && rec.rMultiple > 0;
  if (rec.tp1HitTs) {
    if (typeof rec.rr2 === "number" && typeof rec.rMultiple === "number"
        && rec.rMultiple > rec.rr + 0.005) return "zweites Ziel erreicht";
    return "erste Haelfte am Ziel, Rest am nachgezogenen Stop";
  }
  if (istGewinn) return "Ziel erreicht";
  return "Stop";
}

async function sendNtfyErgebnis(asset, rec, bilanz) {
  if (!NTFY_TOPIC) return;
  const r = typeof rec.rMultiple === "number" ? rec.rMultiple : null;
  if (r === null) return;

  const gewinn = r > 0, verlust = r < 0;
  const tag = gewinn ? "white_check_mark" : verlust ? "x" : "heavy_minus_sign";
  const wort = gewinn ? "Gewinn" : verlust ? "Verlust" : "Null";
  const vz = r > 0 ? "+" : "";

  const zeilen = [
    `${rec.direction} ${asset.display}`,
    `Einstieg  ${preis(rec.entry)}`,
    `Ausstieg  ${preis(rec.exitPrice)}`,
    `Grund     ${ausstiegsGrund(rec)}`,
  ];
  // Dauer nur, wenn sie plausibel ist. Bei den Altdatensaetzen mit
  // doppelt umgerechneter resolvedTs waere sie negativ - dann lieber
  // weglassen als Unsinn melden.
  if (rec.fillTs && rec.resolvedTs && rec.resolvedTs > rec.fillTs) {
    const min = Math.round((rec.resolvedTs - rec.fillTs) / 60000);
    const std = Math.floor(min / 60);
    zeilen.push(`Dauer     ${std ? std + " h " : ""}${min % 60} min`);
  }
  if (bilanz) {
    zeilen.push("");
    zeilen.push(`Bilanz    ${bilanz.anzahl} Trades, ${bilanz.treffer} % Treffer, `
      + `${bilanz.summe >= 0 ? "+" : ""}${dezimal(bilanz.summe, 1)} R gesamt`);
  }

  try {
    await fetch(`https://ntfy.sh/${encodeURIComponent(NTFY_TOPIC)}`, {
      method: "POST",
      signal: AbortSignal.timeout(15000),
      headers: {
        Title: `${wort} ${vz}${dezimal(r, 2)} R: ${asset.name} ${rec.direction}`,
        // Bewusst "default": ein Ergebnis steht schon fest, es gibt nichts
        // mehr zu entscheiden. Nur die Eroeffnung ist eilig.
        Priority: "default",
        Tags: tag,
        Click: "https://tiamghaffari-dev.github.io/tjr-dashboard/history.html",
      },
      body: zeilen.join("\n"),
    });
    console.log(`ERGEBNIS gesendet: ${asset.name} ${rec.direction} ${vz}${dezimal(r, 2)}R`);
  } catch (e) {
    console.error(`ntfy-Ergebnismeldung fehlgeschlagen fuer ${asset.name}:`, e.message || e);
  }
}

// Tiam, 2026-07-24 ("Live-Analyse im Browser (Phase 3)"): engine.js ist ein
// reines CommonJS-Modul (kein require() drinnen, kein "use strict", nur
// top-level function-Deklarationen + ein `if (typeof module !== "undefined")`-
// gewaechter Export-Block), laesst sich deshalb unveraendert als normales
// <script>-Tag im Browser einbetten - der Export-Block wird dort einfach
// uebersprungen (module ist im Browser undefined), alle Funktionen landen
// im globalen Scope. So kann report_template.html dieselbe Signal-Logik
// (buildSignal/buildAnnotations/etc.) live auf dem eh schon per Binance/
// Finnhub-WebSocket ankommenden Tick-Buffer laufen lassen, statt auf den
// naechsten 5-15-Minuten-Cron-Lauf zu warten - EIN Code-Pfad fuer Server
// und Client statt einer zweiten, potenziell abweichenden JS-Kopie.
function readEngineJsSource() {
  return fs.readFileSync(path.join(__dirname, "engine.js"), "utf8");
}

/* Kerzen kompakt in die Seite schreiben (06.11.2026, siehe kerzen_packen.js).
 * Nur fuer Vorlagen, die den Entpacker ueberhaupt eingebettet bekommen - sonst
 * stuende dort ein Objekt, wo die Seite eine Liste erwartet. Die Pruefung
 * laeuft deshalb ueber den Platzhalter, nicht ueber den Dateinamen. */
function payloadFuerVorlage(tpl, payload) {
  if (tpl.indexOf("__KERZEN_PACKEN_SOURCE__") < 0) return payload;
  return {
    ...payload,
    assets: (payload.assets || []).map((a) => (a && a.ltf
      ? { ...a, ltf: kp.packeKerzen(a.ltf) }
      : a)),
  };
}

function renderFromTemplate(templateFile, outFile, payload) {
  const templatePath = path.join(__dirname, "docs", templateFile);
  const tpl = fs.readFileSync(templatePath, "utf8");
  const out = tpl
    .replace("__KERZEN_PACKEN_SOURCE__", () => fs.readFileSync(path.join(__dirname, "kerzen_packen.js"), "utf8"))
    .replace("__PRECOMPUTED_JSON__", JSON.stringify(payloadFuerVorlage(tpl, payload)))
    .replace("__GENERATED_AT__", `Zuletzt aktualisiert: ${payload.generatedAt}`)
    .replace("__ENGINE_JS_SOURCE__", () => readEngineJsSource());
  fs.writeFileSync(path.join(__dirname, "docs", outFile), out, "utf8");
  console.log(`docs/${outFile} geschrieben.`);
}

async function main() {
  // Rein lesend und gekapselt. Steht bewusst GANZ AM ANFANG und vollstaendig
  // getrennt von allem, was ein Signal berechnet - das Umfeld wird spaeter
  // nur an fertige Signale angehaengt.
  ladeUmfeldHistorie();

  // ==========================================================================
  // SELBSTJUSTIERUNG ZUERST - hier stand frueher ein schwerer Fehler.
  // ==========================================================================
  // Bis 2026-09-08 wurde dieser Block ERST NACH der Signalberechnung
  // ausgefuehrt (ladeTuning/setTuning standen ~50 Zeilen weiter unten, hinter
  // der Asset-Schleife). Die Folge: `buildSignal()` rechnete IMMER mit den
  // Standardwerten aus engine.js, und die in tuning.json gespeicherten Werte
  // wirkten auf kein einziges Signal. Da jeder Lauf ein frischer Prozess ist,
  // wurden die Modulwerte danach ohnehin wieder zurueckgesetzt.
  //
  // Damit war die Selbstjustierung selbst dann wirkungslos, wenn sie
  // ausgeloest haette. Der alte Kommentar an der Stelle behauptete sogar
  // ausdruecklich "BEVOR irgendein Signal gerechnet wird" - er beschrieb eine
  // Absicht, nicht den Code. **Merksatz: bei Reihenfolge-Annahmen die
  // Zeilennummern nachsehen, nicht den Kommentar glauben.**
  const signalsLog = loadSignalsLog();
  const nowTs = Date.now();
  // "Jetzt" in der Kerzen-Zeitbasis - fillTs stammt aus einer Kerze und darf
  // NICHT mit der echten Uhrzeit verglichen werden (die bekannte Zwei-Uhren-
  // Falle dieses Projekts).
  const jetztPseudo = parseTs(etPseudoDateStr(nowTs));
  const tuning = ladeTuning();
  // Erkunden: an einem Teil der Tage bewusst einen Nachbarwert fahren, damit
  // ueberhaupt Vergleichsgruppen entstehen (siehe auto_tune.js). Tagesstabil,
  // damit ein Trade unter demselben Wert aufgeloest wird, unter dem er
  // eroeffnet wurde.
  const heute = tageswerte(tuning, signalsLog, viennaDateStr());
  const aktiveWerte = heute.werte;
  setTuning(aktiveWerte);
  setRuleTuning(aktiveWerte);
  console.log("Selbstjustierung aktiv:", JSON.stringify(aktiveWerte));
  if (heute.erkundet) {
    console.log(`ERKUNDUNG heute: ${heute.erkundet.wert} = ${heute.erkundet.probiert} `
      + `statt ${heute.erkundet.statt} (um Vergleichsdaten zu erzeugen)`);
  }

  const assets = [];
  const ltfFullBySymbol = {};
  const m1FullBySymbol = {};        // 1min-Kerzen, nur fuers Archiv
  const korreliertFullBySymbol = {}; // ^NDX u.ae., nur fuers Archiv
  for (const asset of ASSETS) {
    try {
      // ACHTUNG: Diese Stelle packt das Ergebnis von analyzeAsset() NEU zusammen
      // und uebernimmt nur die hier namentlich genannten Felder. Ein neues Feld
      // in analyzeAsset() allein reicht also nicht - es muss HIER ebenfalls
      // eingetragen werden, sonst erreicht es die Seite nie.
      // (Am 01.10.2026 genau so passiert, und zwei Tage davor schon einmal bei
      // der Insider-Seite. Beide Male war die Quelle richtig und das Umpacken
      // hat das Feld verschluckt.)
      const {
        sig, ann, ltf, ltfFull, m1Full, korreliertFull, weeklyTrend, dailyBias, htfRecent,
        chartDaily, chartWeekly,
      } = await analyzeAsset(asset);
      assets.push({
        asset, sig, ann, ltf, error: null, aiNote: null, weeklyTrend, dailyBias, htfRecent,
        chartDaily, chartWeekly,
      });
      ltfFullBySymbol[asset.symbol] = ltfFull;
      m1FullBySymbol[asset.symbol] = m1Full || [];
      korreliertFullBySymbol[asset.symbol] = korreliertFull || [];
      console.log(`OK   ${asset.name}: bias=${sig.bias} signal=${sig.signal}`);
    } catch (e) {
      assets.push({
        asset, sig: null, ann: null, ltf: null, error: e.message || String(e), aiNote: null,
      });
      console.error(`FEHLER ${asset.name}: ${e.message || e}`);
    }
  }

  let news = [];
  // Ob der Abruf GEKLAPPT hat, ist fuer Regel R12 entscheidend: eine leere
  // Liste kann "heute keine Termine" heissen oder "Abruf fehlgeschlagen".
  // Ohne diese Unterscheidung wuerde ein Ausfall stillschweigend als
  // "keine News, alles frei" durchgehen - genau die Art stiller Fehlannahme,
  // die der Status "unbekannt" verhindern soll.
  let newsOk = false;
  try {
    news = await loadNews();
    newsOk = true;
  } catch (e) {
    console.error("News-Abruf fehlgeschlagen (wird ignoriert):", e.message || e);
  }

  for (const item of assets) {
    if (item.error) continue;
    item.aiNote = computeMarketContextOpinion(item.asset, item.sig, item.ltf, item.htfRecent, item.weeklyTrend, news);
    // Umfeld fuer die ANZEIGE. Dieselbe Funktion wie beim Loggen, derselbe
    // Nullfall. Wird nur an ein bereits fertiges Analyse-Ergebnis gehaengt.
    item.umfeld = umfeldFuerSignal(item.asset.symbol, Date.now());
    // Anzahl heutiger High-Impact-Termine kommt live aus dem News-Abruf, den
    // der Report ohnehin macht - fuer HEUTE ist das die bessere Quelle als
    // die Historie, die erst am Abend geschrieben wird.
    if (item.umfeld && newsOk) item.umfeld.termineHeute = news.length;
  }
  console.log(`Kontext-Einschaetzung (regelbasiert, kein API-Call): ${assets.filter((a) => a.aiNote).length}/${assets.length} Assets.`);

  // State (welches Asset zuletzt ENTRY war) wird immer geschrieben, damit
  // git add state.json nie auf eine fehlende Datei trifft. Nur das SENDEN
  // der Push-Benachrichtigung haengt am optionalen NTFY_TOPIC UND am
  // Handelsfenster (Tiam tradet nur 9-10 + 15-17 Uhr Wien wie TJR selbst — ein
  // ENTRY ausserhalb dieses Fensters wird trotzdem angezeigt, aber nicht
  // per Push gemeldet, um Alert-Spam ausserhalb der eigentlichen Handelszeit
  // zu vermeiden).
  const inWindow = isViennaTradingWindow();
  const prevState = loadPrevState();
  const newState = {};
  // EINMALIGE NACHLADUNG der vollen 60 Tage. Der normale Lauf holt nur 25 Tage
  // (CHART_HISTORY_DAYS + FETCH_BUFFER_DAYS); die restlichen ~35 Tage, die
  // Yahoo noch hergibt, waeren sonst fuer immer verloren, sobald sie aus dem
  // 60-Tage-Fenster fallen. Laeuft genau einmal - danach verhindert die
  // Markierungsdatei jede Wiederholung, und das laufende Mitschreiben
  // uebernimmt ab dann die Fortschreibung.
  const BACKFILL_MARKE = path.join(__dirname, "daten", ".nachladung_erledigt");
  if (!fs.existsSync(BACKFILL_MARKE)) {
    console.log("Einmalige Nachladung der Kurshistorie (60 Tage) laeuft ...");
    let summe = 0;
    for (const asset of ASSETS) {
      try {
        const yahooSymbol = YAHOO_SYMBOL_MAP[asset.symbol];
        if (!yahooSymbol) continue;
        const roh = await fetchYahooChart(yahooSymbol, "5m", 60);
        const kerzen = loadCandles(roh);
        const a = archiviere(__dirname, asset.symbol, kerzen);
        summe += a.neu;
        console.log(`  nachgeladen ${asset.symbol}: ${kerzen.length} Kerzen, davon ${a.neu} neu`);
      } catch (e) {
        console.error(`  Nachladung fehlgeschlagen fuer ${asset.symbol} (wird uebersprungen):`, e.message || e);
      }
    }
    fs.mkdirSync(path.dirname(BACKFILL_MARKE), { recursive: true });
    fs.writeFileSync(BACKFILL_MARKE, new Date().toISOString() + "\n", "utf8");
    console.log(`Nachladung abgeschlossen: ${summe} Kerzen ergaenzt.`);
  }

  // EINMALIGE NACHLADUNG 1min + SMT-Vergleichsindex (13.12.2026).
  // Anlass: Muse hat nachgewiesen, dass sich die Live-Engine aus dem bisherigen
  // 5min-Archiv nicht nachrechnen laesst - es fehlt die 1min-Bestaetigungsstufe
  // (engine.js find1minConfirmation) und beim ^GSPC der ^NDX fuer die
  // SMT-Pruefung. Ab jetzt wird beides laufend mitgeschrieben; diese Nachladung
  // holt einmalig, so weit Yahoo zurueckreicht.
  // Fenster: 1min nur ~7 Tage (noch knapper als die 60 Tage bei 5min),
  // ^NDX als 5min-Reihe die vollen 60.
  const BACKFILL_M1_MARKE = path.join(__dirname, "daten", ".nachladung_1min_erledigt");
  if (!fs.existsSync(BACKFILL_M1_MARKE)) {
    console.log("Einmalige Nachladung 1min (7 Tage) + SMT-Vergleichsindex (60 Tage) laeuft ...");
    let summeM1 = 0;
    for (const asset of ASSETS) {
      try {
        const yahooSymbol = YAHOO_SYMBOL_MAP[asset.symbol];
        if (!yahooSymbol) continue;
        const roh = await fetchYahooChart(yahooSymbol, "1m", 7);
        const kerzen = loadCandles(roh);
        const a = archiviere(__dirname, asset.symbol, kerzen, "1min");
        summeM1 += a.neu;
        console.log(`  nachgeladen ${asset.symbol} 1min: ${kerzen.length} Kerzen, davon ${a.neu} neu`);
      } catch (e) {
        console.error(`  1min-Nachladung fehlgeschlagen fuer ${asset.symbol} (wird uebersprungen):`, e.message || e);
      }
    }
    for (const [assetSymbol, korSymbol] of Object.entries(SMT_CORRELATED_YAHOO_SYMBOL)) {
      try {
        const roh = await fetchYahooChart(korSymbol, "5m", 60);
        const kerzen = loadCandles(roh);
        const a = archiviere(__dirname, korSymbol, kerzen);
        summeM1 += a.neu;
        console.log(`  nachgeladen ${korSymbol} 5min (Vergleich fuer ${assetSymbol}): ${kerzen.length} Kerzen, davon ${a.neu} neu`);
      } catch (e) {
        console.error(`  Nachladung fehlgeschlagen fuer ${korSymbol} (wird uebersprungen):`, e.message || e);
      }
    }
    fs.mkdirSync(path.dirname(BACKFILL_M1_MARKE), { recursive: true });
    fs.writeFileSync(BACKFILL_M1_MARKE, new Date().toISOString() + "\n", "utf8");
    console.log(`Nachladung 1min abgeschlossen: ${summeM1} Kerzen ergaenzt.`);
  }

  for (const item of assets) {
    if (item.error) continue;

    // Tiam, 2026-08-07: "ich moechte das sie selbststaendig wird."
    // Erster Punkt, an dem das Regelwerk das Verhalten TATSAECHLICH aendert
    // statt es nur zu kommentieren: verletzt ein Signal eine scharf
    // geschaltete TJR-Regel (blocking: true), wird daraus kein ENTRY - es
    // wird also weder als Paper-Trade geloggt noch ein Alert ausgeloest.
    // Muss VOR der isEntry-Pruefung stehen, sonst waere der Trade schon
    // geloggt, bevor die Regel greift.
    // Tiam, 2026-08-10 (Bootcamp Tag 49, selbst transkribiert): TJR lehnt nach
    // einem Verlust einen sofortigen Nachfolgetrade ausdruecklich ab - "do I
    // want to get another trade in, [put] more risk on the table? no [...] it
    // just doesn't make sense [...] there's just no reason". Fuer Regel R11.
    //
    // ACHTUNG Zwei-Uhren-Falle: rec.resolvedTs ist PSEUDO-Zeit (ET-Wanduhr als
    // UTC gelesen), nowTs ist echte Epoche. Direkt subtrahieren ergaebe einen
    // um mehrere Stunden verschobenen Abstand - genau der Fehler, der schon
    // die Equity-Kurve und resolveSignals() erwischt hat. Deshalb wird nowTs
    // durch dieselbe real->pseudo-Pipeline geschickt wie die Kerzen.
    const nowPseudo = parseTs(etPseudoDateStr(nowTs));
    let letzterVerlust = null;
    for (const rec of signalsLog) {
      if (rec.asset !== item.asset.symbol) continue;
      if (rec.status !== "loss" || !rec.resolvedTs) continue;
      if (!letzterVerlust || rec.resolvedTs > letzterVerlust.resolvedTs) letzterVerlust = rec;
    }
    item.lastLoss = letzterVerlust
      ? {
        stundenHer: Math.round(((nowPseudo - letzterVerlust.resolvedTs) / 3600000) * 10) / 10,
        rMultiple: letzterVerlust.rMultiple,
      }
      : null;
    // Naechster High-Impact-Termin fuer Regel R12. Die ForexFactory-Daten
    // liegen bereits vor (loadNews oben), wurden bisher aber nur fuer einen
    // Hinweissatz benutzt und nirgends messbar festgehalten.
    //
    // ACHTUNG, genau UMGEKEHRT zur Zwei-Uhren-Falle bei R11: hier wird NICHT
    // in Pseudo-Zeit gerechnet. Sowohl nowTs (Date.now()) als auch das
    // date-Feld des Kalenderfeeds (ISO mit Zeitzonen-Offset) sind echte
    // Epochenwerte - eine Umrechnung wuerde den Abstand hier VERFAELSCHEN.
    // Pseudo-Zeit gilt nur fuer Kerzen und alles, was aus ihnen abgeleitet ist.
    let newsSoon = null;
    for (const e of news) {
      const t = new Date(e.date).getTime();
      if (Number.isNaN(t) || t < nowTs) continue;
      const minuten = Math.round((t - nowTs) / 60000);
      if (!newsSoon || minuten < newsSoon.minuten) {
        newsSoon = { minuten, event: e.event, currency: e.currency };
      }
    }
    item.newsSoon = newsSoon;
    // Laeuft in diesem Wert schon eine Position? Muss VOR der Regelpruefung
    // stehen - bisher wurde das erst weiter unten fuer die Anzeige ermittelt,
    // also lange nachdem der Einstieg bereits geloggt war. Die Engine wusste
    // zum Entscheidungszeitpunkt schlicht nicht, dass sie gerade nachlegt.
    // Realer Fall 2026-08-17: ETHUSD LONG 14:02, nochmal LONG 14:56, beide -1R.
    // Beobachtungs-Trades bewusst ausgeklammert: sie sind nur Messung. Wuerde
    // R14 sie mitzaehlen, koennte eine Beobachtung einen ECHTEN Trade
    // blockieren - dann haette das Mitschreiben die Strategie veraendert,
    // genau das, was es nicht darf.
    const offeneImWert = signalsLog.some(
      (r) => r.asset === item.asset.symbol && !r.beobachtung
        && (r.status === "open" || r.status === "partial"),
    );
    item.ruleCheck = evaluateRules(item.sig, { inTradingWindow: inWindow, ann: item.ann, dailyBias: item.dailyBias, weeklyTrend: item.weeklyTrend, lastLoss: item.lastLoss, newsSoon, newsGeladen: newsOk, hasOpenTrade: offeneImWert });
    item.ruleSummary = ruleSummary(item.ruleCheck);
    const blocked = blockingViolations(item.ruleCheck);
    if (blocked.length > 0 && item.sig.signal === "ENTRY") {
      item.sig.signal = "Kein Entry (TJR-Regel verletzt)";
      item.sig.blockedBy = blocked.map((b) => ({ id: b.id, title: b.title, detail: b.detail }));
      item.sig.detail = `Von der Regelpruefung gestoppt: ${blocked.map((b) => b.detail).join(" ")} `
        + `(urspruengliche Analyse: ${item.sig.detail})`;
      console.log(`REGEL-STOPP ${item.asset.name}: ${blocked.map((b) => b.id).join(", ")}`);
    }

    const isEntry = item.sig.signal === "ENTRY";
    newState[item.asset.symbol] = isEntry;
    const wasEntry = !!prevState[item.asset.symbol];
    // Tiam, 2026-07-12: neue Trades werden jetzt NUR innerhalb des
    // Handelsfensters geloggt ("die KI soll nur zwischen 15 und 17 Uhr
    // analysieren") - seit 2026-07-15 zusaetzlich 9-10 Uhr Wien (London-
    // Session, siehe isViennaTradingWindow()). Vorher
    // wurde ein mechanisches ENTRY ausserhalb des Fensters trotzdem als
    // Paper-Trade erfasst (nur der Push-Alert war gesperrt). Jetzt: ausserhalb
    // des Fensters wird ein erkanntes Setup zwar noch angezeigt (siehe
    // outsideBadge im Template), aber nicht mehr geloggt/getradet.
    // ZEITRAHMEN-KONFLIKT (Tiam, 2026-10-01). Bootcamp Tag 48 woertlich:
    // "there [are] conflicting bias[es] [across] time frames - so we don't
    // really know where price wants to go [...] every single thing is in
    // alignment, because that's when you're gonna have the highest
    // probability." Dazu Tag 49: "can we go against daily bias? no".
    //
    // Gemessen an 298 eigenen Trades - und das Ergebnis ist der Grund, warum
    // die Regel NUR als Kombination sinnvoll ist:
    //   R9 allein ok  EW -0,057  |  verletzt -0,046   -> kein Unterschied
    //   R10 allein ok EW -0,076  |  verletzt -0,030   -> kein Unterschied
    //   BEIDE ok      EW -0,007 (n=122)
    //   einer verletzt EW -0,085 (n=176)
    // Einzeln hilft also keine der beiden, zusammen schon - genau das sagt TJR.
    //
    // WICHTIG: "unbekannt" (fehlende Daten) zaehlt NICHT als Konflikt. Sonst
    // wuerde ein Ausfall des Daily-/Weekly-Abrufs stillschweigend jeden Trade
    // blockieren - dieselbe Falle wie bei der einmaligen Fuellneuberechnung.
    //
    // Blockierte Signale werden trotzdem als BEOBACHTUNG mitgeschrieben. So
    // folgen die echten Trades TJRs Regel, ohne dass die Messdaten verloren
    // gehen - der Unterschied laesst sich damit weiter verfolgen.
    const konflikt = hatZeitrahmenKonflikt(item.ruleCheck);
    const beobGrund = !inWindow ? "ausserhalb-fenster" : (konflikt ? "zeitrahmen-konflikt" : false);
    if (isEntry && !wasEntry && !beobGrund) {
      logNewSignal(signalsLog, item.asset, item.sig, item.ann, nowTs, item.ruleCheck, item.dailyBias, item.weeklyTrend, aktiveWerte, false);
      console.log(`PAPER-TRADE geloggt: ${item.asset.name} ${item.sig.bias === "bullish" ? "LONG" : "SHORT"} (${item.sig.signalTf || "5m"})`);

      /* -------------------------------------------------------------------
       * Dieselbe Order im Bybit-DEMO-Konto aufgeben (06.12.2026).
       *
       * Genau HIER und nicht beim Fuellen: die Limit-Order muss im Buch
       * liegen, BEVOR der Markt den Einstiegspreis erreicht - sonst prueft
       * das Experiment nichts. Die ganze Frage lautet ja, ob die Fuellung,
       * die die Simulation einfach annimmt, in der Wirklichkeit zustande
       * kommt und was nach Gebuehren uebrig bleibt.
       *
       * Nur echte Trades, keine Beobachtungen - deshalb dieser Zweig und
       * nicht der darunter.
       *
       * Das Ergebnis wird am Signal mitgeschrieben: Bybits Demo haelt
       * Transaktionen nur 7 Tage vor, spaeteres Nachschlagen geht also nicht.
       * Ein Fehler hier darf den Lauf nie kippen - das Papierkonto laeuft
       * unabhaengig weiter.
       * ----------------------------------------------------------------- */
      if (bybit.istEingerichtet()) {
        const neuerTrade = signalsLog[signalsLog.length - 1];
        try {
          const r = await bybit.platziereOrder(neuerTrade);
          neuerTrade.bybit = r.ok
            ? { ok: true, orderId: r.orderId, gesendetTs: Date.now(), menge: r.gesendet.qty, limit: r.gesendet.price }
            : { ok: false, grund: r.grund, gesendetTs: Date.now() };
          console.log(r.ok
            ? `  -> Bybit-Demo: Order liegt (${r.gesendet.qty} ${r.gesendet.symbol} @ ${r.gesendet.price})`
            : `  -> Bybit-Demo NICHT platziert: ${r.grund}`);
        } catch (e) {
          neuerTrade.bybit = { ok: false, grund: String(e && e.message ? e.message : e).slice(0, 160) };
          console.error("  -> Bybit-Demo Ausnahme:", neuerTrade.bybit.grund);
        }
      }
    } else if (isEntry && !wasEntry) {
      logNewSignal(signalsLog, item.asset, item.sig, item.ann, nowTs, item.ruleCheck, item.dailyBias, item.weeklyTrend, aktiveWerte, beobGrund);
      console.log(`BEOBACHTUNG mitgeschrieben (${beobGrund}, zaehlt nicht zur Bilanz): ${item.asset.name}`);
    }
    if (ltfFullBySymbol[item.asset.symbol]) {
      // Kurshistorie mitschreiben, bevor irgendetwas anderes passiert. Nutzt
      // die ohnehin geholten 5min-Kerzen - keine zusaetzliche Netzabfrage.
      // Hintergrund: Yahoo liefert 5min nur 60 Tage rueckwirkend, alles
      // Aeltere ist unwiederbringlich weg (siehe kerzen_archiv.js).
      // Ein Fehler hier darf den Lauf niemals kippen - reines Mitschreiben.
      try {
        const a = archiviere(__dirname, item.asset.symbol, ltfFullBySymbol[item.asset.symbol]);
        if (a.neu > 0) console.log(`  Archiv ${item.asset.symbol}: +${a.neu} Kerzen (${a.dateien.join(", ")})`);
      } catch (e) {
        console.error(`Kerzen-Archiv fehlgeschlagen fuer ${item.asset.symbol} (wird ignoriert):`, e.message || e);
      }
      // 1min dazu (13.12.2026): die Engine verlangt nach der 5min-Zone eine
      // 1min-Bestaetigung. Ohne diese Reihe im Archiv misst ein Rueckwaertstest
      // eine andere Engine. Die Kerzen liegen ohnehin schon im Speicher.
      try {
        const m1 = m1FullBySymbol[item.asset.symbol];
        if (m1 && m1.length) {
          const a1 = archiviere(__dirname, item.asset.symbol, m1, "1min");
          if (a1.neu > 0) console.log(`  Archiv ${item.asset.symbol} 1min: +${a1.neu} Kerzen`);
        }
      } catch (e) {
        console.error(`1min-Archiv fehlgeschlagen fuer ${item.asset.symbol} (wird ignoriert):`, e.message || e);
      }
      // Vergleichsindex fuer die SMT-Pruefung (aktuell nur ^GSPC <-> ^NDX).
      try {
        const kor = korreliertFullBySymbol[item.asset.symbol];
        const korSymbol = SMT_CORRELATED_YAHOO_SYMBOL[item.asset.symbol];
        if (kor && kor.length && korSymbol) {
          const ak = archiviere(__dirname, korSymbol, kor);
          if (ak.neu > 0) console.log(`  Archiv ${korSymbol} (SMT-Vergleich): +${ak.neu} Kerzen`);
        }
      } catch (e) {
        console.error(`SMT-Archiv fehlgeschlagen fuer ${item.asset.symbol} (wird ignoriert):`, e.message || e);
      }
      einmaligeFuellNeuberechnung(signalsLog, item.asset, ltfFullBySymbol[item.asset.symbol]);
      resolveSignals(signalsLog, item.asset, ltfFullBySymbol[item.asset.symbol]);
      // Obduktion direkt nach dem Aufloesen: jeder abgeschlossene Trade dieses
      // Assets, der noch keine hat, bekommt eine. Einmal berechnet bleibt sie
      // im Log stehen (idempotent) - so wandert die Analyse nicht mehr, wenn
      // die 5min-Historie den Trade irgendwann nicht mehr abdeckt.
      // ADR hier bewusst aus den 5min-Kerzen statt aus 4H: dieselbe Funktion,
      // aber die feinere Serie trifft das echte Tages-High/Low genauer.
      const adrForAsset = medianDailyRange(ltfFullBySymbol[item.asset.symbol]);
      for (const rec of signalsLog) {
        if (rec.asset !== item.asset.symbol) continue;
        if (rec.status === "open" || rec.status === "partial") continue;
        if (rec.postmortem) continue;
        const pm = computePostmortem(rec, ltfFullBySymbol[item.asset.symbol], adrForAsset);
        if (pm) rec.postmortem = pm;
      }
    }
    // Modus pro Asset fuers Dashboard: "analyzing" (aktiv im Handelsfenster),
    // "monitoring" (ausserhalb, aber ein offener Paper-Trade laeuft noch -
    // "nichts machen ausser schauen ob der Trade in die richtige Richtung
    // geht"), "idle" (ausserhalb, nichts offen - komplett pausiert).
    const openRec = signalsLog.find((r) => r.asset === item.asset.symbol && !r.beobachtung
      && (r.status === "open" || r.status === "partial"));
    item.hasOpenTrade = !!openRec;
    // Tiam, 2026-07-15: "wieso nimmt er immer ein entry weg? wenn er ein
    // entry hat und ganz sicher ist das es passt soll er es ja laufen
    // lassen" - vorher gewann "inWindow" IMMER, auch wenn ein echter offener
    // Paper-Trade lief: sobald die frische mechanische Neuberechnung (z.B.
    // weil der Sweep aus dem sweepLookbackBars-Fenster faellt) kein ENTRY
    // mehr bestaetigte, fiel die Anzeige innerhalb des Handelsfensters direkt
    // auf "kein Signal" zurueck statt die laufende offene Position zu zeigen
    // - obwohl der Trade selbst (siehe resolveSignals oben) unveraendert
    // offen und gueltig war. offener Trade hat jetzt IMMER Vorrang vor dem
    // reinen Fenster-Status - "wird beobachtet" bleibt sichtbar, bis
    // resolveSignals ihn tatsaechlich per Stop/Target aufloest, nicht bis
    // die Sweep-Erkennung zufaellig aus dem Lookback-Fenster laeuft.
    item.mode = openRec ? "monitoring" : (inWindow ? "analyzing" : "idle");
    // Melden, sobald ein Trade dieses Assets TATSAECHLICH eroeffnet wurde.
    // resolveSignals() weiter oben hat in diesem Lauf ggf. rec.fillTs gesetzt.
    if (NTFY_TOPIC) {
      for (const rec of signalsLog) {
        if (rec.asset !== item.asset.symbol) continue;
        // Tiam, 2026-09-10: zurueck zu TJRs Zeiten. Beobachtungen melden NIE -
        // sie werden nur noch still mitgeschrieben. Sieben Meldungen taeglich,
        // auch nachts, waren genau die Komplexitaet, die er nicht wollte.
        if (rec.beobachtung || !rec.fillTs || rec.benachrichtigt) continue;
        // IMMER abhaken, auch wenn nichts gesendet wird. Sonst haette der
        // erste Lauf nach dem Einbau den gesamten Altbestand auf einmal
        // verschickt (rund 40 Nachrichten), und nach einem Ausfall des Laufs
        // kaeme ein ganzer Schwall verspaeteter Meldungen nach.
        rec.benachrichtigt = true;
        if ((jetztPseudo - rec.fillTs) / 60000 > ALERT_MAX_ALTER_MIN) continue;
        await sendNtfyFuellung(item.asset, rec);
      }

      // Ergebnis melden, sobald ein Trade dieses Assets fertig ist.
      // Tiam, 16.11.2026: "ich muss immer selber nachschauen, das ist nach
      // einer Zeit ein bisschen bloed."
      //
      // Derselbe Schutz wie oben, und aus denselben Gruenden:
      //   - nur gefuellte Trades (ohne Fuellung gab es nie eine Eroeffnungs-
      //     meldung, also auch keine Ergebnismeldung),
      //   - "open" und "partial" sind Zwischenstaende, kein Ergebnis,
      //   - IMMER abhaken, auch wenn nichts gesendet wird, sonst schickt der
      //     erste Lauf nach dem Einbau den gesamten Altbestand auf einmal
      //     (das waeren gerade 102 Nachrichten).
      const bilanz = bilanzKurz(signalsLog);
      for (const rec of signalsLog) {
        if (rec.asset !== item.asset.symbol) continue;
        if (rec.beobachtung || !rec.fillTs || rec.ergebnisGemeldet) continue;
        if (rec.status === "open" || rec.status === "partial" || rec.status === "unfilled") continue;
        rec.ergebnisGemeldet = true;
        if (!rec.resolvedTs) continue;
        if ((jetztPseudo - rec.resolvedTs) / 60000 > ERGEBNIS_MAX_ALTER_MIN) continue;
        await sendNtfyErgebnis(item.asset, rec, bilanz);
      }
    }
  }
  const meta = prevState._meta || {};
  const todayVienna = viennaDateStr();
  if (meta.windowOpen && !inWindow && meta.lastSessionLogDate !== todayVienna) {
    const sessionLog = loadSessionLog();
    sessionLog.push({
      date: todayVienna,
      closedAt: new Date().toISOString(),
      perAsset: assets.filter((a) => !a.error).map((item) => ({
        symbol: item.asset.symbol,
        bias: item.sig.bias,
        signal: item.sig.signal,
        zoneKind: item.ann.zoneKind,
        sweepType: item.ann.sweep ? item.ann.sweep.type : null,
        hasOpenTrade: item.hasOpenTrade,
      })),
    });
    fs.writeFileSync(SESSION_LOG_PATH, JSON.stringify(sessionLog, null, 2), "utf8");
    console.log(`Session-Log geschrieben fuer ${todayVienna} (Handelsfenster geschlossen).`);
    meta.lastSessionLogDate = todayVienna;
  }
  meta.windowOpen = inWindow;
  newState._meta = meta;

  fs.writeFileSync(STATE_PATH, JSON.stringify(newState, null, 2), "utf8");
  fs.writeFileSync(SIGNALS_LOG_PATH, JSON.stringify(signalsLog, null, 2), "utf8");
  try {
    const b1 = bestand(__dirname, "1min");
    if (b1.zeilen) console.log(`Kurshistorie 1min: ${b1.zeilen} Kerzen in ${b1.dateien} Dateien (${b1.von} bis ${b1.bis})`);
    const b = bestand(__dirname);
    console.log(`Kurshistorie im Archiv: ${b.zeilen} Kerzen in ${b.dateien} Dateien (${b.von} bis ${b.bis})`);
  } catch (e) { /* nur Protokoll, nie kritisch */ }

  // Selbstjustierung ganz am Ende: erst jetzt sind die Trades dieses Laufs
  // aufgeloest, also stehen die aktuellsten Ergebnisse zur Verfuegung. Die
  // Aenderung wirkt bewusst erst im NAECHSTEN Lauf - damit bleibt der Wert,
  // unter dem ein Trade eroeffnet wurde, waehrend seiner gesamten Laufzeit
  // derselbe. Sonst waere "welcher Wert war aktiv" nicht mehr eindeutig.
  try {
    const ergebnis = justiere(tuning, signalsLog, new Date().toISOString());
    speichereTuning(ergebnis.stand);
    for (const zeile of ergebnis.bericht) console.log("  Justierung:", zeile);
    if (ergebnis.geaendert) {
      console.log(`SELBSTJUSTIERUNG: ${ergebnis.geaendert.wert} ${ergebnis.geaendert.von} -> ${ergebnis.geaendert.zu}`);
    }
  } catch (e) {
    // Ein Fehler hier darf niemals den Report-Lauf kippen - die Justierung ist
    // eine Zusatzfunktion, kein Kernbestandteil.
    console.error("Selbstjustierung fehlgeschlagen (wird ignoriert):", e.message || e);
  }
  const closedSignals = signalsLog.filter((r) => r.status === "win" || r.status === "loss");
  const wins = closedSignals.filter((r) => r.status === "win").length;
  console.log(`Paper-Trades: ${signalsLog.length} gesamt, ${closedSignals.length} abgeschlossen (${wins} Gewinn), ${signalsLog.filter((r) => r.status === "open" || r.status === "partial").length} offen.`);
  if (!NTFY_TOPIC) {
    console.log("NTFY_TOPIC nicht gesetzt — Push-Benachrichtigungen werden uebersprungen.");
  }

  // Vergangene Paper-Trade-Signale (win/loss/open/stale) der letzten
  // CHART_HISTORY_DAYS pro Asset anhaengen, damit report_template.html sie
  // direkt im Chart als Marker einzeichnen kann (Tiam, 2026-07-11).

  const chartHistoryCutoff = Date.now() - CHART_HISTORY_DAYS * 86400000;
  for (const item of assets) {
    if (item.error) continue;
    item.signals = signalsLog
      // Beobachtungen (ausserhalb der Handelszeiten) gehoeren NICHT in den
      // Chart: es waren keine handelbaren Trades, und Tiam, 2026-09-05:
      // "wer soll das checken" - der Chart soll zeigen, was zaehlt.
      // In der Historie sind sie weiterhin einzeln aufgefuehrt.
      .filter((r) => r.asset === item.asset.symbol && !r.beobachtung && r.entryTs >= chartHistoryCutoff)
      .map((r) => ((r.status === "open" || r.status === "partial")
        ? { ...r, unrealizedR: unrealizedR(r, item.sig.currentPrice) }
        : r));
  }

  // Tiam, 2026-08-06: "immer video auf fehler zurueck weisen um die nicht mehr
  // zu machen." Jedes Signal wird gegen TJRs quellenbelegtes Regelwerk geprueft
  // (tjr_rules.js) - so ist am Signal selbst sichtbar, welche seiner Regeln
  // erfuellt sind und welche nicht, statt dass die Regeln unsichtbar im Code
  // stecken. Rein additiv: das mechanische Signal wird dadurch NICHT veraendert
  // oder blockiert, es bekommt nur ein Pruefergebnis angehaengt.
  const payload = {
    generatedAt: new Date().toISOString(),
    assets,
    news,
    aiEnabled: true,
    alertsEnabled: !!NTFY_TOPIC,
    inTradingWindow: inWindow,
    knownGaps: KNOWN_GAPS,
  };

  renderFromTemplate("report_template.html", "index.html", payload);
  renderFromTemplate("chart_template.html", "chart.html", payload);

  // Tiam, 2026-07-12: "mach auf der Webseite eine Seite die man anklicken
  // kann [...] wo man den Verlauf aller Assets sieht wie die Analyse lief,
  // also erfolgreich oder nicht." - eigene Seite mit der KOMPLETTEN
  // signals_log.json-Historie (nicht nur die letzten CHART_HISTORY_DAYS wie
  // beim Chart), pro Asset gruppiert mit Win-Rate. Offene Trades bekommen
  // denselben unrealizedR-Fortschritt wie im Haupt-Dashboard.
  const historyPayload = {
    generatedAt: new Date().toISOString(),
    assetsMeta: ASSETS.map((a) => ({
      symbol: a.symbol, name: a.name, display: a.display, icon: a.icon,
    })),
    signals: signalsLog.map((r) => {
      if (r.status !== "open" && r.status !== "partial") return r;
      const item = assets.find((a) => !a.error && a.asset.symbol === r.asset);
      const currentPrice = item ? item.sig.currentPrice : null;
      return { ...r, unrealizedR: unrealizedR(r, currentPrice) };
    }),
  };
  renderFromTemplate("history_template.html", "history.html", historyPayload);

  // Methoden-Seite: stellt TJRs Vorgehen je Zeitrahmen neben das, was die
  // Engine tatsaechlich tut, und macht sichtbar, welche Stufe erzwungen wird
  // und welche nur gemessen. Tiam, 2026-10-02: er soll es nachpruefen koennen,
  // statt mir glauben zu muessen. Reine Anzeige - ein Fehler hier darf den
  // Report nicht kippen.
  try {
    const n = methodeSeite.baue(__dirname, TJR_RULES, signalsLog);
    console.log(`docs/tjr_methode.html geschrieben (${n} Zeichen).`);
  } catch (e) {
    console.error("Methoden-Seite fehlgeschlagen (wird ignoriert):", e.message || e);
  }
}

main().catch((e) => {
  console.error("Unerwarteter Fehler:", e);
  process.exit(1);
});
