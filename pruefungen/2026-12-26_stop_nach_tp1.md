# Pruefung: Wohin mit dem Stop, wenn TP1 erreicht ist?

Protokoll geschrieben und eingecheckt am 26.12.2026, BEVOR das Ergebnis
berechnet wurde. Von Tiam freigegeben: nur rechnen, nichts an der Engine
aendern. Bis 180 Trades wird daraus auf keinen Fall eine Regel.

## Frage
Bringt es mehr, den Stop der zweiten Haelfte nach TP1 auf den EINSTIEG zu
legen statt auf TP1?

* A (heute): Stop auf TP1
* B: Stop auf dem Einstiegspreis

In beiden Varianten endet die zweite Haelfte am Stop oder an TP2.

## Was vorher schon bekannt war
Streuung der Differenz (Beobachtungen 0,48 R, Trades 0,65 R), Anzahl der
TP2 Treffer unter A und wie schnell der Stop bei A ausloest. Der Mittelwert
der Differenz wurde NICHT angeschaut.

## Rechnung
* Hauptgruppe: alle zuverlaessigen Beobachtungen mit erreichtem TP1
* Gegenprobe: die echten Trades mit erreichtem TP1
* 5 Minuten Kerzen aus daten/5min, Start mit der Kerze NACH tp1HitTs
* Liegen Stop und TP2 in derselben Kerze, gilt der Stop (vorsichtig)
* Differenz je Trade = 0,5 * (B - A) in R, nach Kosten: Stop als Taker,
  TP2 als Maker
* Standardfehler nach Kalendertagen gebuendelt, weil BTC, ETH und XRP oft
  dasselbe tun
* Funding fehlt und wird als Einschraenkung genannt, ebenso die Haltedauer

## Erfolg nur, wenn ALLES zutrifft
1. Differenz in der Hauptgruppe groesser als 3 Standardfehler
2. Differenz mindestens 0,05 R je TP1 Trade
3. erste und zweite Zeithaelfte zeigen dieselbe Richtung
4. die echten Trades zeigen dieselbe Richtung

Sonst lautet das Ergebnis: kein Beleg, Stop bleibt auf TP1.

## Was danach passiert
Bei Erfolg: Vorschlag, B als Schattenvariante mitzuschreiben. Entscheidung
ueber eine echte Aenderung fruehestens bei 180 Trades und nur durch Tiam.
