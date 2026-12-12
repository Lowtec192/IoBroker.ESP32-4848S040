# Matrix-Sync – gemeinsames Protokoll für den „digitalen Regen“

Version 1 · Referenz für alle Geräte und Adapter

Diese Beschreibung gilt gleichlautend für:

| Repo | Rolle |
|---|---|
| Lowtec192/DSPI-Display | Bedienteil (T-Display S3), Zeichenregen 320 × 170 |
| Lowtec192/ESP32-4848S040 | Wandpanel (480 × 480, LVGL), Zeichenregen in voller Farbe |
| Lowtec192/Statusdisplay | MAX7219-Statusdisplays, fallende Punkte, Regen läuft durchs Rack |
| Lowtec192/ioBroker.statusdisplay | Auslöser aus ioBroker |
| Lowtec192/IoBroker.ESP32-4848S040 | Auslöser aus ioBroker |

**Maßgeblich ist die Fassung in Lowtec192/DSPI-Display.** Die anderen Repos legen
eine Kopie unter `docs/matrix-sync.md` ab. Änderungen am Protokoll werden zuerst
hier gemacht und dann übernommen.

## Grundidee

Übers Netz gehen nur wenige Nachrichten: Start, Stopp, optional der Musiktakt.
Den Regen berechnet jedes Gerät selbst – aus Startzeit `t0`, Zufallszahl `seed`
und der aktuellen Uhrzeit. Alle Geräte verwenden dieselbe Rechenvorschrift
(siehe unten), deshalb laufen sie gleich, ohne pro Bild etwas auszutauschen.
Ein Gerät, das später dazukommt, steigt an der richtigen Stelle ein.

## Transport

- UDP-Multicast, Gruppe `239.255.77.1`, Port `7701`.
- Einstellbare Alternative: Broadcast an das eigene Subnetz (gleicher Port), falls
  Router oder Repeater Multicast filtern.
- Ein JSON-Objekt (UTF-8) pro Paket, höchstens 512 Byte.
- Jedes Paket enthält `"p":"mx"` und `"v":1`. Pakete mit anderem `p` werden
  verworfen. Unbekannte Felder und unbekannte `cmd` werden ignoriert.
- Optional `"net":"<name>"`: Ist auf einem Gerät ein Netzname eingestellt, nimmt es
  nur Pakete mit genau diesem Namen an (z. B. um Testgeräte zu trennen).
  Ohne eingestellten Namen werden Pakete ohne `net` angenommen.
- Empfänger leiten Pakete **nie** weiter.
- Ein Gerät reagiert auf seine eigenen Pakete genauso wie auf fremde
  (Multicast-Loopback oder direkter interner Aufruf).

## Nachrichten

### `start`

```json
{"p":"mx","v":1,"cmd":"start","id":"7f3a91c2","t0":1765478823500,"dur":60,
 "seed":2864434397,"spd":100,"dens":60,"col":"#00ff41","txt":"","grp":"*",
 "src":"bedienteil"}
```

| Feld | Typ | Bedeutung |
|---|---|---|
| `id` | String, 8 Hex | Kennung des Durchlaufs (zufällig). Doppelte Pakete gleicher `id` werden ignoriert. |
| `t0` | Zahl | Startzeit, Unix-Zeit in Millisekunden. Der Absender setzt `jetzt + 500`. |
| `dur` | Zahl | Dauer in Sekunden, `0` = läuft bis `stop`. |
| `seed` | Zahl, uint32 | Grundlage aller Zufallswerte. |
| `spd` | Zahl, 25–400 | Tempo in Prozent, Standard 100. |
| `dens` | Zahl, 1–100 | Dichte in Prozent, Standard 60. |
| `col` | String `#rrggbb` | Grundfarbe (Farbdisplays). Einfarbige Geräte ignorieren sie. |
| `txt` | String, ≤ 32 Byte | Optionaler Text, der im Regen erscheint. Darstellung gerätespezifisch. |
| `grp` | String | `*` = alle Geräte, sonst nur Geräte dieser Gruppe (z. B. `rack`). |
| `src` | String | Name des Absenders, nur zur Anzeige. |

Fehlende Felder bekommen die Standardwerte aus der Tabelle.

### `stop`

```json
{"p":"mx","v":1,"cmd":"stop","id":"7f3a91c2","fade":2000}
```

`id:"*"` beendet jeden laufenden Durchlauf. `fade` = Ausblenddauer in ms
(Standard 1000). Ein Stopp mit fremder `id` wird ignoriert.

### `beat` (optional)

```json
{"p":"mx","v":1,"cmd":"beat","id":"7f3a91c2","lvl":180,"pk":1}
```

Nur während eines laufenden Durchlaufs, höchstens 20 Pakete pro Sekunde.
`lvl` = Pegel 0–255, `pk` = 1 bei erkanntem Taktschlag. Empfänger dürfen damit
Helligkeit oder Leuchten modulieren, **nicht** die Tropfenpositionen.
Wird nur einmal gesendet (keine Wiederholung).

### `hello` (optional)

```json
{"p":"mx","v":1,"cmd":"hello","src":"statusdisplay-2","kind":"statusdisplay",
 "grp":"rack","ver":"1.4.0"}
```

Jedes Gerät etwa alle 60 s und einmal nach dem Start. Weboberflächen und Adapter
können damit die Teilnehmer anzeigen.

## Zuverlässigkeit und Zeit

- `start` und `stop` werden **dreimal** gesendet (0, 150, 300 ms) mit gleicher `id`.
  Empfänger merken sich mindestens die letzten 4 `id`s.
- Alle Geräte stellen ihre Uhr per NTP. Die Durchlaufzeit ist
  `t = jetzt_ms − t0` (Unix-Zeit in ms).
- Ist `t < 0`, wartet das Gerät bis `t0`. Ist `t` größer als die Dauer, wird das
  Paket ignoriert. Dazwischen steigt das Gerät mitten im Durchlauf ein.
- Hat ein Gerät keine gültige Uhrzeit (Jahr < 2024), setzt es
  `t0 = Empfangszeit + 500` nach eigener Uhr. Es läuft dann nur annähernd synchron.
- Jedes Gerät zeichnet mit seiner eigenen Bildrate. Positionen hängen nur von `t` ab.

## Rechenvorschrift für den Regen

### Fläche

Jedes Gerät (bzw. jede Gruppe, siehe Rack) hat eine Fläche aus `W` Spalten und
`H` Zeilen. Eine Zelle ist ein LED-Punkt (Statusdisplay) oder ein Zeichenfeld
(Bedienteil, Wandpanel; Zellgröße wählt das Gerät).

### Hash

Alle Zufallswerte kommen aus dieser Funktion (alle Werte uint32, Überlauf erwünscht):

```c
static inline uint32_t mx_mix(uint32_t x) {
  x ^= x >> 16; x *= 0x7feb352dU;
  x ^= x >> 15; x *= 0x846ca68bU;
  x ^= x >> 16; return x;
}
static inline uint32_t mx_hash(uint32_t seed, uint32_t c, uint32_t n, uint32_t j) {
  uint32_t h = mx_mix(seed ^ 0x9E3779B9U);
  h = mx_mix(h ^ c);
  h = mx_mix(h ^ n);
  return mx_mix(h ^ j);
}
```

```js
const mxMix = x => { x >>>= 0;
  x ^= x >>> 16; x = Math.imul(x, 0x7feb352d);
  x ^= x >>> 15; x = Math.imul(x, 0x846ca68b);
  x ^= x >>> 16; return x >>> 0; };
const mxHash = (seed, c, n, j) => {
  let h = mxMix((seed ^ 0x9E3779B9) >>> 0);
  h = mxMix(h ^ c); h = mxMix(h ^ n); return mxMix(h ^ j); };
```

Prüfwerte (C und JS müssen exakt diese Zahlen liefern):

| Aufruf | Ergebnis |
|---|---|
| `mx_hash(1, 2, 3, 4)` | `2399904952` |
| `mx_hash(2864434397, 31, 1000, 3)` | `2757036628` |

### Tropfen

Jede Spalte `c` ist in Zeitfenster von `P = 400` ms eingeteilt, `n = 0, 1, 2, …`.
In jedem Fenster entsteht höchstens ein Tropfen:

| Wert | Formel |
|---|---|
| vorhanden | `mx_hash(seed,c,n,0) % 100 < dens` |
| Start (ms) | `s = n·P + mx_hash(seed,c,n,1) % P` |
| Tempo (Zellen/s × 100) | `v = (600 + mx_hash(seed,c,n,2) % 1000) · spd / 100` |
| Schweiflänge (Zellen) | `L = 4 + mx_hash(seed,c,n,3) % 12` |
| Kopfzeile | `y = (t − s) · v / 100000` (Ganzzahl, abgerundet; Geräte mit feiner Auflösung dürfen den Bruchteil zum Glätten nutzen) |

- Ein Tropfen ist sichtbar, solange `y ≥ 0` und `y − L < H`.
  Der Kopf ist am hellsten, der Schweif wird nach oben dunkler (Verlauf gerätespezifisch).
- Pro Bild müssen je Spalte nur die Fenster von
  `max(0, ⌊(t − Tmax)/P⌋)` bis `⌊t/P⌋` geprüft werden, mit
  `Tmax = (H + 16) · 100000 / vmin` und `vmin = 600 · spd / 100`.
- Bei `dur > 0` entstehen ab `t ≥ dur·1000` keine neuen Tropfen mehr
  (`s ≥ dur·1000` wird übersprungen). Die laufenden fallen aus dem Bild,
  danach ist der Durchlauf beendet.
- Welche Zeichen in den Zellen stehen und wie oft sie wechseln, entscheidet jedes
  Gerät selbst – das muss nicht synchron sein.

## Rack (Statusdisplays)

Statusdisplays einer Master/Slave-Kette bilden eine gemeinsame Fläche, Gruppe `rack`:

```
virtuelle Fläche "rack" (W = breitestes Display)
y  0..7   Master
y  8..9   (Lücke, unsichtbar)
y 10..17  Slave 1
y 18..19  (Lücke)
y 20..27  Slave 2 (letzter)
```

- Reihenfolge: Master oben, danach die Slaves in ihrer Reihenfolge bis zum letzten ganz unten.
- Breite je Display aus den vorhandenen Einstellungen (Anzahl MAX7219-Module × 8).
  `W` = Breite des breitesten Displays.
  Schmalere Displays sitzen mittig: `x0 = ⌊(W − w) / 2⌋`.
- Lücke zwischen den Displays: `gap` Zeilen, Standard 2.
- Display `i` (0 = Master) hat `y0 = i · (8 + gap)`. `H = n · 8 + (n − 1) · gap`.
- Jedes Display rechnet alle Tropfen der Fläche, zeichnet aber nur
  Spalten `x0 … x0 + w − 1` und Zeilen `y0 … y0 + 7`.
- Wie die Displays `i`, `n`, `W` und `gap` kennen, regelt die Statusdisplay-Firmware
  über ihre bestehende Master/Slave-Verbindung.

Bedienteil und Wandpanel haben jeweils ihre eigene Fläche (keine Gruppe nötig);
sie teilen mit dem Rack nur Start, Stopp, Tempo, Dichte, Farbe und Takt.

## Auslösen

- **Geräte:** Knopf in der Weboberfläche, Bildschirmschoner (einstellbar: nur lokal
  oder für alle), beim Bedienteil zusätzlich MQTT. Das Gerät sendet `start`/`stop`
  selbst und reagiert auf sein eigenes Paket.
- **ioBroker-Adapter:** Datenpunkte im Kanal `matrix`:

  | Datenpunkt | Typ | Wirkung |
  |---|---|---|
  | `matrix.active` | boolean, rw | `true` sendet `start`, `false` sendet `stop` |
  | `matrix.duration` | number (s) | Dauer für den nächsten Start, 0 = endlos |
  | `matrix.speed` / `matrix.density` | number (%) | Tempo / Dichte |
  | `matrix.color` | string | Grundfarbe |
  | `matrix.text` | string | Text im Regen |

  Der Adapter sendet das Paket selbst per UDP (Node `dgram`). Empfängt er ein `start`
  oder `stop` von einem Gerät, setzt er `matrix.active` entsprechend (mit `ack:true`).
  Läuft ioBroker in Docker, ist Host-Netzwerk nötig; Multicast geht nicht durch das
  Bridge-Netz.
