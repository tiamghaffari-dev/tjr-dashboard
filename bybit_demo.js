"use strict";
/* ===========================================================================
 * bybit_demo.js - Orders im Bybit-DEMO-Konto aufgeben
 * ===========================================================================
 * Tiam, 06.12.2026: "ich moechte mal schauen, ob die KI auch Demo-Trading
 * hier machen kann."
 *
 * WARUM UEBERHAUPT. Die bisherige Papierrechnung nimmt an, dass exakt am
 * Einstiegspreis gefuellt wird - ohne Gebuehr, ohne Schlupf, ohne
 * Verzoegerung. Im September ist genau in dieser Ecke der Phantom-Fuellungs-
 * Fehler aufgefallen. Das Demo-Konto prueft die Ausfuehrung gegen ein echtes
 * Orderbuch und beantwortet damit die Frage, die die Simulation nicht
 * beantworten kann: wird dieses Signal ueberhaupt gefuellt, und was bleibt
 * nach Gebuehren uebrig?
 *
 * Gerechnet am 06.12.2026: bei Bybit-Perpetuals rund 0,055 % je Seite, also
 * 0,11 % hin und zurueck. Gegen die medianen Stop-Abstaende (BTC 0,60 %,
 * ETH 0,73 %, XRP 1,08 % des Kurses) frisst das rund 0,136 R je Trade - und
 * damit fast die Haelfte des gemessenen Krypto-Erwartungswerts von 0,304 R.
 *
 * ---------------------------------------------------------------------------
 * SICHERHEIT - drei Dinge, die hier absichtlich eng gebaut sind:
 *
 * 1. Die Adresse ist FEST verdrahtet und wird vor jedem Aufruf geprueft.
 *    Es gibt keinen Schalter, keine Umgebungsvariable und keinen Parameter,
 *    mit dem dieses Modul auf api.bybit.com zeigen koennte. Tiams echtes
 *    Konto mit 400 Euro ist damit nicht aus Versehen erreichbar, sondern
 *    technisch unerreichbar.
 *
 * 2. Ohne gesetzte Geheimnisse passiert NICHTS. Kein Fehler, kein Abbruch -
 *    das Modul meldet "nicht eingerichtet" und der Lauf geht normal weiter.
 *
 * 3. Nur Krypto. GBPUSD, Gold und der S&P liegen bei Bybit als USDT-
 *    Perpetuals bzw. MT5-CFDs vor und sind damit ANDERE Instrumente als die,
 *    aus denen Einstieg, Stop und Ziel gerechnet wurden (siehe den
 *    Gold-Spot-Futures-Versatz vom 04.12.). Die wuerden systematisch falsche
 *    Fuellungen liefern und das ganze Experiment entwerten.
 * ===========================================================================
 */

const crypto = require("crypto");

// Fest verdrahtet. Siehe Punkt 1 oben - bewusst eine Konstante und kein
// konfigurierbarer Wert.
const DEMO_BASIS = "https://api-demo.bybit.com";

// Nur Werte, bei denen Bybit dasselbe Instrument fuehrt wie die Engine.
const SYMBOLE = {
  BTCUSD: "BTCUSDT",
  ETHUSD: "ETHUSDT",
  XRPUSD: "XRPUSDT",
};

const KATEGORIE = "linear";        // USDT-Perpetuals
const RISIKO_ANTEIL = 0.01;        // 1 % je Trade, wie im Papierkonto
const EMPFANGSFENSTER = "10000";   // ms, Bybits recv_window

function schluessel() {
  const key = process.env.BYBIT_DEMO_KEY;
  const secret = process.env.BYBIT_DEMO_SECRET;
  return (key && secret) ? { key, secret } : null;
}

function istEingerichtet() { return schluessel() !== null; }

/* ---------------------------------------------------------------------------
 * Signatur nach Bybit V5: HMAC-SHA256 ueber
 * timestamp + apiKey + recvWindow + (queryString bei GET | body bei POST).
 * Die Reihenfolge ist zwingend, und der Body muss ZEICHENGENAU derselbe
 * String sein, der spaeter gesendet wird - deshalb wird hier der bereits
 * serialisierte String signiert und nicht das Objekt.
 * ------------------------------------------------------------------------- */
function signiere(secret, zeitstempel, apiKey, nutzlast) {
  return crypto.createHmac("sha256", secret)
    .update(zeitstempel + apiKey + EMPFANGSFENSTER + nutzlast)
    .digest("hex");
}

async function ruf(pfad, methode, daten) {
  const s = schluessel();
  if (!s) return { ok: false, grund: "nicht eingerichtet" };

  // Guertel und Hosentraeger: selbst wenn jemand DEMO_BASIS spaeter aendert,
  // bricht der Aufruf hier ab, statt auf dem Echtkonto zu landen.
  if (!DEMO_BASIS.startsWith("https://api-demo.bybit.com")) {
    throw new Error("Abbruch: Basis-Adresse ist nicht die Demo-Umgebung");
  }

  const zeit = String(Date.now());
  const istGet = methode === "GET";
  const nutzlast = istGet
    ? new URLSearchParams(daten || {}).toString()
    : JSON.stringify(daten || {});
  const signatur = signiere(s.secret, zeit, s.key, nutzlast);

  const url = DEMO_BASIS + pfad + (istGet && nutzlast ? "?" + nutzlast : "");
  try {
    const antwort = await fetch(url, {
      method: methode,
      signal: AbortSignal.timeout(15000),
      headers: {
        "X-BAPI-API-KEY": s.key,
        "X-BAPI-TIMESTAMP": zeit,
        "X-BAPI-RECV-WINDOW": EMPFANGSFENSTER,
        "X-BAPI-SIGN": signatur,
        "Content-Type": "application/json",
      },
      body: istGet ? undefined : nutzlast,
    });
    // Erst als Text lesen, dann parsen. Sonst verschluckt ein
    // JSON-Parsefehler die eigentliche Antwort, und man sieht nur
    // "Unexpected token" statt dem, was Bybit wirklich geschickt hat.
    const text = await antwort.text();
    let j;
    try {
      j = JSON.parse(text);
    } catch (e) {
      return { ok: false, grund: "Antwort ist kein JSON (HTTP " + antwort.status + "): "
        + text.slice(0, 200).replace(/\s+/g, " ") };
    }
    // retCode 0 = in Ordnung. Alles andere ist ein Fehler, den Bybit im
    // Klartext mitliefert - der wird weitergereicht statt verschluckt.
    if (j.retCode !== 0) {
      return { ok: false, grund: "Bybit " + j.retCode + ": " + (j.retMsg || "?"), roh: j };
    }
    return { ok: true, daten: j.result };
  } catch (e) {
    return { ok: false, grund: String(e && e.message ? e.message : e).slice(0, 160) };
  }
}

/* ---------------------------------------------------------------------------
 * Mengen- und Preisschritte je Symbol. Bybit lehnt Orders ab, deren Menge
 * nicht auf qtyStep passt oder deren Preis nicht auf tickSize - das ist der
 * haeufigste Grund, warum eine erste Anbindung scheitert. Einmal je Lauf
 * geholt und gemerkt.
 * ------------------------------------------------------------------------- */
const schrittweiten = new Map();

async function schritte(symbol) {
  if (schrittweiten.has(symbol)) return schrittweiten.get(symbol);
  const a = await ruf("/v5/market/instruments-info", "GET", { category: KATEGORIE, symbol });
  if (!a.ok || !a.daten || !a.daten.list || !a.daten.list.length) return null;
  const i = a.daten.list[0];
  const w = {
    mengeSchritt: Number(i.lotSizeFilter.qtyStep),
    mengeMin: Number(i.lotSizeFilter.minOrderQty),
    preisSchritt: Number(i.priceFilter.tickSize),
  };
  schrittweiten.set(symbol, w);
  return w;
}

// Abrunden auf ein Vielfaches von schritt. Der Umweg ueber die
// Nachkommastellen vermeidet, dass aus 0.1 + 0.2 die beruehmten
// 0.30000000000000004 werden und Bybit die Order wegen "invalid qty" ablehnt.
function aufSchritt(wert, schritt) {
  if (!schritt || !isFinite(schritt)) return wert;
  const stellen = (String(schritt).split(".")[1] || "").length;
  return Number((Math.floor(wert / schritt) * schritt).toFixed(stellen));
}

async function kontostand() {
  const a = await ruf("/v5/account/wallet-balance", "GET",
    { accountType: "UNIFIED", coin: "USDT" });
  if (!a.ok) return a;
  try {
    const c = a.daten.list[0].coin.find((x) => x.coin === "USDT");
    return { ok: true, usdt: Number(c.walletBalance), verfuegbar: Number(c.availableToWithdraw || c.walletBalance) };
  } catch (e) {
    return { ok: false, grund: "Kontostand nicht lesbar" };
  }
}

/* ---------------------------------------------------------------------------
 * Eine Order aufgeben: Limit am Einstiegspreis, Stop und Ziel gleich
 * mitgegeben.
 *
 * Limit statt Markt, weil die Engine nur alle fuenf Minuten laeuft. Eine
 * Marktorder wuerde zu einem Preis ausgefuehrt, der mit dem Signal nichts
 * mehr zu tun hat. Die Limit-Order liegt dagegen im Buch und wird genau dann
 * gefuellt, wenn der Markt den Einstiegspreis erreicht - also genau das, was
 * die Simulation annimmt. Damit wird die Annahme pruefbar, statt sie
 * weiterhin zu setzen.
 *
 * orderLinkId ist die Signal-ID. Bybit lehnt doppelte orderLinkId ab, und
 * genau das ist hier erwuenscht: selbst wenn derselbe Lauf zweimal denselben
 * Trade sieht, entsteht nie eine zweite Position.
 * ------------------------------------------------------------------------- */
async function platziereOrder(signal) {
  // Zuerst, damit ohne Geheimnisse eine klare Meldung kommt und nicht ein
  // Folgefehler aus dem ersten Abruf ("Schrittweiten nicht abrufbar").
  if (!istEingerichtet()) return { ok: false, grund: "nicht eingerichtet" };

  const symbol = SYMBOLE[signal.asset];
  if (!symbol) return { ok: false, grund: "Asset nicht im Demo-Versuch: " + signal.asset };

  const w = await schritte(symbol);
  if (!w) return { ok: false, grund: "Schrittweiten nicht abrufbar" };

  const k = await kontostand();
  if (!k.ok) return k;

  const abstand = Math.abs(signal.entry - signal.stop);
  if (!(abstand > 0)) return { ok: false, grund: "Stop-Abstand ist null" };

  // Menge so, dass ein ausgeloester Stop genau RISIKO_ANTEIL des Kontos kostet.
  const roh = (k.usdt * RISIKO_ANTEIL) / abstand;
  const menge = aufSchritt(roh, w.mengeSchritt);
  if (menge < w.mengeMin) {
    return { ok: false, grund: "Menge " + menge + " unter Mindestgroesse " + w.mengeMin
      + " (Konto " + Math.round(k.usdt) + " USDT, Stop-Abstand " + abstand.toFixed(2) + ")" };
  }

  const koerper = {
    category: KATEGORIE,
    symbol,
    side: signal.direction === "LONG" ? "Buy" : "Sell",
    orderType: "Limit",
    qty: String(menge),
    price: String(aufSchritt(signal.entry, w.preisSchritt)),
    timeInForce: "GTC",
    orderLinkId: String(signal.id).slice(0, 36),
    stopLoss: String(aufSchritt(signal.stop, w.preisSchritt)),
    takeProfit: String(aufSchritt(signal.target, w.preisSchritt)),
    tpslMode: "Full",
  };

  const a = await ruf("/v5/order/create", "POST", koerper);
  if (!a.ok) return { ok: false, grund: a.grund, gesendet: koerper };
  return { ok: true, orderId: a.daten.orderId, orderLinkId: a.daten.orderLinkId, gesendet: koerper };
}

/* Order wieder zuruecknehmen. Gebraucht fuer den Verbindungstest: dort wird
 * eine Order weit weg vom Markt aufgegeben (die also nicht fuellen kann) und
 * sofort wieder storniert - damit ist der Schreibweg geprueft, ohne dass eine
 * Position entsteht. */
async function storniereOrder(symbol, orderId) {
  const a = await ruf("/v5/order/cancel", "POST", { category: KATEGORIE, symbol, orderId });
  return a.ok ? { ok: true, orderId: a.daten.orderId } : a;
}

/* Demo-Guthaben auffuellen. Nur im Demo-Konto ueberhaupt vorhanden; auf dem
 * Echtkonto gibt es diesen Endpunkt nicht - ein weiterer Beleg dafuer, dass
 * dieses Modul nur dort arbeiten kann. Bybit erlaubt eine Anfrage je Minute. */
async function fuelleAuf(betrag) {
  const a = await ruf("/v5/account/demo-apply-money", "POST",
    { adjustType: 0, utaDemoApplyMoney: [{ coin: "USDT", amountStr: String(betrag) }] });
  return a.ok ? { ok: true } : a;
}

/* Offene Orders und Positionen lesen - damit der Lauf mitschreiben kann, was
 * aus einer Order geworden ist. Bybits Demo haelt Transaktionen nur 7 Tage
 * vor (steht so im Erstellungsdialog), deshalb wird jede Fuellung sofort ins
 * eigene Protokoll uebernommen statt spaeter nachgeschlagen. */
async function offeneOrders() {
  const a = await ruf("/v5/order/realtime", "GET", { category: KATEGORIE, settleCoin: "USDT" });
  return a.ok ? { ok: true, liste: a.daten.list || [] } : a;
}

async function positionen() {
  const a = await ruf("/v5/position/list", "GET", { category: KATEGORIE, settleCoin: "USDT" });
  return a.ok ? { ok: true, liste: a.daten.list || [] } : a;
}

/* Ausfuehrungen der letzten Stunden - daraus entsteht der echte Fuellpreis
 * samt Gebuehr, also genau die Zahlen, wegen denen das Experiment laeuft. */
async function ausfuehrungen(seitMs) {
  const d = { category: KATEGORIE, limit: 100 };
  if (seitMs) d.startTime = String(seitMs);
  const a = await ruf("/v5/execution/list", "GET", d);
  return a.ok ? { ok: true, liste: a.daten.list || [] } : a;
}

module.exports = {
  istEingerichtet, platziereOrder, storniereOrder, fuelleAuf,
  kontostand, offeneOrders, positionen, schritte,
  ausfuehrungen, SYMBOLE, DEMO_BASIS, RISIKO_ANTEIL, aufSchritt, signiere,
};
