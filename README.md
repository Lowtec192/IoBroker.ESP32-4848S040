![Logo](admin/esp32-4848s040.png)

# ioBroker.esp32-4848s040

Ein Adapter für Lowtecs ESP32-Geräte, mehrere je Instanz, jedes unter seiner Seriennummer:

- **Wandpanel** (GUITION ESP32-4848S040 oder BigTreeTech Panda Touch) mit der Firmware aus [Lowtec192/ESP32-4848S040](https://github.com/Lowtec192/ESP32-4848S040). Die Seiten entstehen im Designer der Web-Oberfläche des Panels; der Adapter sorgt dafür, dass die Kacheln die ioBroker-Werte zeigen und Bedienungen in ioBroker ankommen.
- **Statusdisplay** (MAX7219-LED-Matrix, Seeed XIAO ESP32-C6/S3) mit der Firmware aus [Lowtec192/Statusdisplay](https://github.com/Lowtec192/Statusdisplay) – ab Adapter 0.4.0, ersetzt den Adapter [statusdisplay](https://github.com/Lowtec192/ioBroker.statusdisplay) (siehe [Umzug](#umzug-vom-adapter-statusdisplay)).

Was der Adapter kann:

- **Automatisch abonniert:** Das Gerät meldet, welche Datenpunkte es braucht – beim Panel die Kacheln, beim Statusdisplay (ab Firmware 3.35) die Dienste und Taster. Genau diese abonniert der Adapter und schickt jede Änderung sofort per WebSocket. Nach einer Änderung am Gerät passt sich das ohne Zutun an.
- **Bedienung:** Tippen, Regler, Thermostat usw. am Panel und Taster am Statusdisplay setzen den Datenpunkt als Befehl (`ack=false`). Der Text vom Gerät wird passend zu `common.type` umgewandelt (Zahl mit Komma, Wahrheitswert, Grenzen `min`/`max`).
- **Datenpunkt-Auswahl am Gerät:** Der Knopf „Auswählen“ im Designer des Panels (ab Panel-Firmware 0.7.0) bzw. „…“ an Diensten und Tastern des Statusdisplays (ab 3.35) durchsucht den Objektbaum über den Adapter – nach ID, Name, Kanal und Raum, auf Wunsch nur passende Typen. Einheit und Grenzen werden mit übernommen.
- **Steuerung:** Panel: Seite, Bildschirm an/aus, Helligkeit, Meldung einblenden, Relais. Statusdisplay: Modus, Helligkeit, Lauf- und Prioritätstexte, Töne, Timer, Störungen quittieren. Beide: Neustart, Firmware-Update.
- **Patsch-Geste** (Panel ab 0.7.0): Drückt jemand mit der flachen Hand auf das Panel, wird `control.palm` für eine Sekunde `true`.
- **Matrix-Regen**: startet und stoppt den gemeinsamen „digitalen Regen“ auf allen Geräten (Wandpanels ab Firmware 0.8.0, Bedienteil, Statusdisplays ab 3.34) über `matrix.active` und meldet, wenn ein Gerät ihn startet.
- **Speicher für die Wandpanels** (Panel ab Firmware 0.19.0): automatische Sicherung, Verläufe in einer eigenen SQLite-Datenbank (auch für eCharts und Skripte), Diashow, Ereignisprotokoll und Firmware-Updates – ohne SD-Karte im Panel, siehe [Speicher](#speicher-für-die-wandpanels).
- **Suche im Netz** per mDNS findet beide Gerätetypen.

Voraussetzung: **Panel-Firmware 0.6.1 oder neuer** (Datenpunkt-Auswahl und Patsch-Geste ab 0.7.0), **Statusdisplay ab 3.16**, für Datenpunkte an Diensten/Tastern und die Suche ab **3.35**; js-controller ≥ 6.0.11, Admin ≥ 7.0.23, Node.js ≥ 20. Die Datenbank (Verläufe, Sicherung, Protokoll) braucht **Node.js ≥ 22.13**; mit älterem Node.js läuft alles andere wie bisher, und im Log steht ein Hinweis.

## Installation

Der Adapter steht (noch) nicht im offiziellen Repository.

Im Admin: **Adapter** → Expertenmodus einschalten → **Installieren aus eigener URL** → Reiter für eine eigene URL → `https://github.com/Lowtec192/ioBroker.esp32-4848s040` eintragen → Installieren. Die Adresse genau so klein schreiben: ioBroker leitet den Adapternamen aus dem Repo-Namen ab und findet den installierten Ordner sonst nicht („Cannot install … : 0“). Danach unter **Instanzen** eine Instanz anlegen, falls das nicht automatisch passiert. Ein Update geht genauso.

Oder auf der Konsole:

```bash
cd /opt/iobroker
iob url https://github.com/Lowtec192/ioBroker.esp32-4848s040
iob add esp32-4848s040
```

## Einstellungen

### Geräte

| Feld | Bedeutung |
|---|---|
| Aktiv | Zeile vorübergehend abschalten, ohne sie zu löschen |
| Typ | *automatisch* fragt das Gerät (`/api/status`), sonst Wandpanel oder Statusdisplay |
| Name | Optional, sonst nimmt der Adapter den Namen aus dem Gerät |
| IP-Adresse oder Hostname | Feste IP ist am zuverlässigsten; `wandpanel-a1b2c3.local` geht auch ohne Avahi auf dem ioBroker-Rechner |
| API-Schlüssel | Nur, wenn dieses Gerät einen anderen Schlüssel hat als unter *Optionen* eingetragen |
| Benutzer / Passwort | Nur Statusdisplay: Anmeldung der Web-Oberfläche, falls dort kein API-Schlüssel gesetzt ist |

**Im Netz suchen und neue Geräte hinzufügen** findet Panels und Statusdisplays per mDNS und hängt neue Zeilen an (danach speichern). In Docker ohne Host-Netz klappt mDNS meist nicht – dann die IP eintragen. **Verbindung testen** fragt eine Adresse mit dem eingetragenen Schlüssel (oder Benutzer/Passwort) ab. **Aus Adapter statusdisplay übernehmen** siehe [Umzug](#umzug-vom-adapter-statusdisplay). Alles braucht eine laufende Instanz.

### Optionen

| Feld | Bedeutung |
|---|---|
| API-Schlüssel | Gilt für alle Geräte. Nur nötig, wenn auf dem Gerät unter *Einstellungen → Zugang* ein API-Schlüssel gesetzt ist. Wird verschlüsselt gespeichert. |
| Status-Intervall (Wandpanels) | Wie oft Systemwerte (WLAN, Temperatur, Speicher, SD-Karte) gelesen werden, Standard 60 s. Kachelwerte und Zustand gehen sofort. |
| Abfrage Statusdisplays | Wie oft der Zustand eines Statusdisplays abgefragt wird, Standard 10 s. Ab Firmware 3.35 meldet das Display Änderungen (Modus, Störung, Taster, Timer …) selbst, dann kommt die Abfrage sofort. |
| Zeitlimit | für REST-Aufrufe und den Verbindungsaufbau |
| Anzeigedauer Meldung | für `control.toast` |
| Nur bestätigte Werte | Schickt nur `ack=true` an die Geräte. Sonst zeigt das Gerät einen Befehl sofort an, noch bevor das Ziel ihn bestätigt. |

Unter *Optionen* steht auch der Schalter für die **Firmware**: Der Adapter sieht alle 6 Stunden auf GitHub nach und hält die neue Version bereit. Installiert wird nichts von selbst, sondern am Panel, in dessen Web-Oberfläche oder mit `control.updateInstall`.

### Verläufe, Sicherungen, Diashow, Protokoll

Siehe [Speicher für die Wandpanels](#speicher-für-die-wandpanels).

### Matrix-Regen

| Feld | Bedeutung |
|---|---|
| Matrix-Regen aktivieren | UDP-Port 7701 öffnen (Standard an) |
| Als Broadcast senden | statt Multicast an 239.255.77.1 – falls Router oder Repeater Multicast nicht durchlassen. Muss zu den Geräten passen. |
| Netzname | leer = Standard. Mit Namen reagieren nur Geräte mit demselben Netznamen (z. B. zum Testen). |

Läuft ioBroker in **Docker**, braucht der Container das Host-Netzwerk (`network_mode: host`), sonst kommen Multicast und Broadcast nicht durch.

## Datenpunkte

Je Gerät unter `esp32-4848s040.<instanz>.<seriennummer>` (letzte 3 Byte der MAC in Kleinbuchstaben, steht auch in der Web-Oberfläche des Geräts). Das Geräte-Objekt trägt den Typ in `native.type`.

### Grundgerüst (alle Geräte)

| Datenpunkt | Typ | Bedeutung |
|---|---|---|
| `info.connected` | boolean | Gerät verbunden (Panel: WebSocket, Statusdisplay: REST-Abfrage) |
| `info.type` | string | `wandpanel` oder `statusdisplay` |
| `info.name`, `info.host`, `info.ip`, `info.serial`, `info.version`, `info.board` | string | Name aus dem Gerät, eingetragene Adresse, IP, Seriennummer, Firmware, Board |
| `info.rssi`, `info.uptime`, `info.heapFree` | number | WLAN in dBm, Laufzeit in s, freier Speicher in kB |
| `info.updateAvailable`, `info.latestVersion` | boolean / string | neue Firmware auf GitHub |
| `info.lastError` | string | letzter Fehler (Befehl abgelehnt, Gerät nicht erreichbar …) |
| `info.datapoints` | number | Anzahl der abonnierten Datenpunkte |
| `control.brightness` | number (rw) | Helligkeit in % (Panel 5–100, Statusdisplay 0–100 = Stufe 0–15) |
| `control.restart` | button | Gerät neu starten |
| `control.updateCheck`, `control.updateInstall` | button | Firmware aus GitHub prüfen bzw. installieren |

`esp32-4848s040.<instanz>.info.connection` ist `true`, wenn alle aktiven Geräte verbunden sind.

### Nur Wandpanel

| Datenpunkt | Typ | Bedeutung |
|---|---|---|
| `info.temperature`, `info.psramFree` | number | Chip-Temperatur, freier PSRAM in kB |
| `info.sd`, `info.sdFree` | boolean / number | SD-Karte eingebunden, freier Platz in MB |
| `control.page` | number (rw) | angezeigte Seite, 0 = erste; die Seitennamen stehen in `common.states` |
| `control.pageName` | string | Name der angezeigten Seite |
| `control.screen` | boolean (rw) | Bildschirm an; `false` schaltet die Beleuchtung aus, bis jemand das Panel berührt |
| `control.sleep` | number | 0 = an, 1 = gedimmt/Bildschirmschoner, 2 = aus |
| `control.backlight` | number | aktuelle Beleuchtung in % |
| `control.wake` | button | Bildschirm aufwecken |
| `control.palm` | boolean | 1 s lang `true`, wenn jemand mit der flachen Hand auf das Panel drückt |
| `info.schedules` | string (JSON) | Zeitpläne der Kacheln, wie sie der Adapter ausführt (siehe *Zeitpläne*) |
| `schedules.enabled` | boolean (rw) | Notfallebene: `false` sperrt alle Zeitpläne dieses Panels im Adapter |
| `schedules.<id>.enabled`, `schedules.<id>.next` | boolean (rw) / number | einzelner Zeitplan im Adapter gesperrt bzw. nächste Schaltung (ms) |
| `info.lastPalm` | number | Zeitpunkt der letzten Patsch-Geste |
| `control.toast` | string (rw) | Text kurz auf dem Panel einblenden |
| `control.backup` | button | Panel jetzt im Adapter sichern |
| `info.lastBackup` | number | Zeitpunkt der letzten Sicherung im Adapter |
| `info.lastEvent` | string | letztes Ereignis am Panel (Bedienung, Start, WLAN …) |
| `relays.1` … `relays.3` | boolean (rw) | nur bei der Relais-Variante (in der Panel-Web-Oberfläche eingeschaltet) |

### Nur Statusdisplay

Beschreibbare Datenpunkte sind fett. Nach einem Befehl holt der Adapter den Status sofort neu; ein Befehl wird erst bestätigt (`ack`), wenn das Display ihn angenommen hat. Lehnt das Display ab (z. B. Lauftexte ausgeschaltet), bleibt der Wert unbestätigt, und die Meldung steht im Log und in `info.lastError`.

**info:** `build`, `heapBlock` (größter freier Block in kB), `load` (% Last der Hauptschleife), `fps`, `role` (master/slave/solo), `websocket` (WebSocket verbunden, ab Firmware 3.35); **control:** **`refresh`** (sofort abfragen)

**display:** **`power`** (`false` = Modus „Aus“, `true` = letzter Modus), **`mode`** (`auto`/`clock`/`overview`/`news`/`off`), **`brightness`** (Stufe 0..15, setzt eine feste Helligkeit – Zeitplan pausiert; dasselbe in % ist `control.brightness`), **`brightnessAuto`**, **`servicesOn`**/**`textOn`**/**`rssOn`**, **`scrollSpeed`** (ms pro Pixel, 10 = schnell … 120 = langsam), `lit`, `screen`, `page`, `scheduleOff`, `scheduleRule`

**text:** **`ticker`** (einmal durchlaufen lassen), **`prio`** (Prioritätstext, bleibt stehen; leer = löschen), **`prioBlink`**, **`clear`**, `running`

**alerts:** `pending`, `count`, `text`, `list` (JSON), `alarm`, **`ack`**, **`beep`** (`info`/`ok`/`fehler`/`stoerung`/`alarm`), **`melody`** (RTTTL, z. B. `Pling:d=16,o=6,b=200:c,e,g`)

**services.\<name\>:** `label`, `value`, `status` (ok/warn/err), `stale` · **sensors.\<seriennummer\>:** `name`, `chip`, `temperature`, `humidity`, `pressure`, `gas`, `smell`, `warm`, `age`, dazu `sensors.alarm` · **slaves.\<seriennummer\>:** `name`, `online`, `paired`, `modules`, `rssi`, `firmware`, `outdated`, `led`, **`prio`** (eigener Prioritätstext nur für diesen Slave)

**weather:** `place`, `temperature`, `feelsLike`, `humidity`, `wind`, `gusts`, `code`, `text`, `icon`, `todayMax`, `todayMin`, `todayText`, `rainProbability`, `rain`, `sunrise`, `sunset` · **waste:** `next`, `nextDate`, `days`, `when`, `reminder`, `reminderActive`, **`ack`**

**timer:** **`start`** (Zahl = Minuten, oder `90s`, `5m`, `1h`, `4:30`), **`name`**, `running`, `ringing`, `remaining`, `duration`, **`stop`**, **`ack`**

**buttons.b\<n\>:** `name`, `count`, **`pressed`** = `short`/`long` – wird bei jedem neuen Druck geschrieben, auch mit gleichem Wert; in Skripten also mit `change: 'any'` reagieren. Ab Firmware 3.35 meldet das Display jeden Druck sofort. Soll ein Taster nur etwas schalten, geht das ohne Skript: am Display die Aktion „ioBroker-Datenpunkt setzen“ wählen.

**printers.\<name\>:** `name`, `reachable`, `state`, `stateText`, `printing`, `progress`, `remain`, `file`, `nozzle`/`nozzleTarget`, `bed`/`bedTarget`, `layer`/`layers`, `error`

Kanäle für Dienste, Sensoren, Drucker, Slaves und Taster entstehen, sobald sie auftauchen. Verschwundene werden nicht gelöscht – bei Bedarf im Objekte-Reiter von Hand entfernen.

**Datenpunkte am Display (ab Firmware 3.35):** In der Web-Oberfläche des Displays bei einem Dienst als Quelle „ioBroker-Datenpunkt …“ wählen und mit „…“ im Objektbaum suchen; dazu, wie der Wert gilt (automatisch, Zahl, Text, Zustand, Zustand umgekehrt). Bei Tastern die Aktion „ioBroker-Datenpunkt setzen“ mit Wert (leer = umschalten). Die Zuordnung steht im Display, nicht im Adapter. Solange der Adapter verbunden ist, gelten diese Dienste als aktuell – ein Zeitlimit am Dienst greift erst, wenn die Verbindung weg ist.

### Matrix-Regen

Für alle Geräte gemeinsam unter `esp32-4848s040.<instanz>.matrix` (Protokoll: [docs/matrix-sync.md](docs/matrix-sync.md)):

| Datenpunkt | Typ | Bedeutung |
|---|---|---|
| `matrix.active` | boolean (rw) | `true` startet den Regen auf allen Geräten, `false` stoppt ihn. Wird auch `true`, wenn ein Gerät startet, und `false` nach Ablauf oder Stopp. |
| `matrix.duration` | number (rw) | Dauer für den nächsten Start in s, 0 = bis Stopp (Standard 60) |
| `matrix.speed` | number (rw) | Tempo 25–400 % (Standard 100) |
| `matrix.density` | number (rw) | Dichte 1–100 % (Standard 60) |
| `matrix.color` | string (rw) | Grundfarbe `#rrggbb` (Standard `#00ff41`) |
| `matrix.text` | string (rw) | Text, der im Regen erscheint (höchstens 32 Byte) |
| `matrix.group` | string (rw) | `*` = alle Geräte (Standard), sonst z. B. `rack` – nur die Statusdisplays im Verbund |
| `matrix.source` | string | wer den letzten Durchlauf gestartet hat (`ioBroker` oder Name des Geräts) |
| `matrix.devices` | string (JSON) | Geräte, die sich in den letzten 3 Minuten gemeldet haben |

## Speicher für die Wandpanels

Braucht Panel-Firmware 0.19.0 oder neuer. Alles liegt im Datenordner der Instanz (`iobroker-data/esp32-4848s040.<instanz>`) und kommt damit ins normale ioBroker-Backup: die Datenbank `wandpanel.db`, die Dateien der Sicherungen und bis zu 300 fertig verkleinerte Diashow-Bilder. Alle Verbindungen gehen vom Adapter zum Panel – am ioBroker-Rechner muss kein Port geöffnet werden, auch in Docker nicht.

### Verläufe

- Jeder Datenpunkt, der auf einem Panel in einer **Diagramm-Kachel** steckt, wird von selbst aufgezeichnet. Weitere schaltet man in der Objektliste am **Zahnrad** ein.
- *alle 5 Minuten*: zeitlich gewichteter Mittelwert, für Messwerte. Nach einem Jahr (einstellbar) werden daraus Stundenwerte mit Mittel, Minimum und Maximum, die dauerhaft bleiben. Grob 100 000 Werte je Datenpunkt und Jahr, also wenige MB.
- *bei jeder Änderung*: für Schalter; auf Wunsch mit Mindeständerung. Diese Werte werden nicht verdichtet.
- Entfernt man eine Kachel, läuft die Aufzeichnung weiter. Ausschalten geht am Zahnrad; vorhandene Werte bleiben, und der Adapter schaltet den Datenpunkt nicht wieder ein.
- **eCharts:** im Diagramm die Instanz `esp32-4848s040.<instanz>` als Datenquelle wählen. **Skripte:** wie beim Adapter history:

```js
getHistory('esp32-4848s040.0', {
    id: '0_userdata.0.temp',
    start: Date.now() - 24 * 3600 * 1000,
    end: Date.now(),
    aggregate: 'average', // none, onchange, minmax, average, min, max, total, count
    step: 3600 * 1000,
}, (err, result) => console.log(result));
```

Dazu kennt der Adapter die Nachrichten `enableHistory`, `disableHistory` und `getEnabledDPs`.

### Sicherungen

- Nach jeder Änderung am Panel und einmal täglich; eine neue Sicherung entsteht nur, wenn sich etwas geändert hat. Je Panel bleiben die letzten 10 automatischen (einstellbar), von Hand angelegte bis zum Löschen. Gleiche Dateien liegen nur einmal auf der Platte.
- Enthalten sind Einstellungen, Seiten, Hintergrundbilder und Icons. **Passwörter** überträgt das Panel nur, wenn dort ein API-Schlüssel oder ein Web-Passwort gesetzt ist; der Adapter speichert die Einstellungen verschlüsselt (mit dem Schlüssel dieses ioBroker-Systems, sie lassen sich also nicht auf einem fremden System lesen). Der WLAN-Zugang ist nie dabei.
- **Zurückspielen:** im Reiter *Sicherungen*, in der Web-Oberfläche des Panels unter *System* oder auf Nachfrage an einem frischen Panel. Auf ein anderes Panel kommen Name und Hostname nicht mit, auf ein anderes Gerät (4848S040 ↔ Panda Touch) auch keine Hintergrundbilder und Hardware-Einstellungen.

### Diashow

Bilder (JPEG oder PNG) im Reiter *Diashow* oder im Admin unter **Dateien** → `esp32-4848s040.<instanz>` → `diashow` ablegen, dazu auf Wunsch einen Ordner auf dem ioBroker-Rechner angeben (z. B. eine NAS-Freigabe; auch Unterordner). Der Adapter dreht sie nach EXIF, verkleinert sie auf die Bildschirmgröße des Panels und schickt sie einzeln. Am Panel im Designer als Bildschirmschoner „Diashow“ wählen.

Dieselben Bilder lassen sich ab Panel-Firmware 0.19.1 auch als **Hintergrund** verwenden: im Designer unter *Hintergrundbild* → „Aus ioBroker …“. Das Bild wird dabei ins Panel kopiert und bleibt auch ohne ioBroker da.

### Bild-Kacheln

Ab Panel-Firmware 0.25.0. Die Kachel „Bild“ zeigt das Bild, auf das ein Datenpunkt verweist:

| Wert des Datenpunkts | Beispiel |
|---|---|
| Adresse | `https://…/bild.png`, auch mit `http://benutzer:passwort@kamera/snapshot.jpg` |
| Datei in ioBroker | `/vis.0/main/img/grundriss.png` |
| Bild im Datenpunkt | `data:image/png;base64,…` |

Es gehen JPEG und PNG bis 15 MB (PNG auch mit durchsichtigem Hintergrund), aber kein GIF, WebP oder SVG und keine Videostreams. Geladen wird, sobald das Bild zu sehen ist, bei jeder Änderung des Datenpunkts und auf Wunsch regelmäßig, z. B. für eine Kamera mit fester Adresse. Das Bild holt der ioBroker-Rechner, das Panel braucht also keinen Zugang zum Internet.

### Zeitpläne

Ab Panel-Firmware 0.26.0. Schalter, Taster, Szenen, Schieberegler, Rollläden, Thermostate und Farbkreise bekommen einen Zeitplan – im Designer bei der Kachel oder am Panel durch langes Drücken auf die Kachel. Je Kachel bis zu 8 Regeln: Wochentage, Uhrzeit oder Sonnenauf-/-untergang mit Versatz, dazu was passieren soll (an, aus, auslösen, auf, ab, ein Wert oder eine Farbe). Die Kachel „Zeitschaltuhr“ zeigt die nächsten Schaltungen; antippen öffnet die Übersicht zum Ein- und Ausschalten und Bearbeiten.

**Geschaltet wird im Adapter.** Er holt sich die Pläne aus dem Layout des Panels, sobald es sich verbindet oder das Layout ändert, und speichert sie in `info.schedules`. So schaltet er auch, wenn das Panel aus oder nicht erreichbar ist, und auch nach einem Neustart des Adapters. Doppelt geschaltet wird nie, weil das Panel selbst keine Zeitpläne ausführt. Die nächsten Schaltzeiten schickt der Adapter ans Panel. Sonnenzeiten berechnet er nach dem Standort in den ioBroker-Systemeinstellungen (Breite/Länge); fehlt der Standort, schalten nur die Regeln mit Uhrzeit. Jede Schaltung steht im Log, abgelehnte Befehle als Warnung. Eine Übersicht aller Zeitpläne mit der nächsten Schaltung zeigt der Reiter **Zeitpläne** in den Adapter-Einstellungen.

**Notfallebene:** Geht ein Panel kaputt, schaltet der Adapter dessen Zeitpläne weiter. Gesperrt werden sie deshalb im Adapter, unabhängig vom Panel: im Reiter **Zeitpläne** („Im Adapter sperren“/„freigeben“) oder über `<seriennummer>.schedules.enabled` (alle Zeitpläne des Panels) und `<seriennummer>.schedules.<id>.enabled` (einzeln), z. B. aus einem Skript oder der Visualisierung. Die Sperre bleibt über Neustarts erhalten und wird am Panel angezeigt („im Adapter gesperrt“). „Aus dem Panel löschen“ entfernt einen Zeitplan aus dem Layout (Panel muss verbunden sein); „Gespeicherte Zeitpläne vergessen“ räumt die Zeitpläne eines kaputten oder ersetzten Panels im Adapter ab. Schaltzeiten, die in eine Pause des Adapters fallen, werden nicht nachgeholt.

### Protokoll

Die Ereignisse aller Panels (Start, WLAN, Bedienungen, Updates …), filterbar nach Panel, Zeitraum und Text. Sie bleiben ein Jahr (einstellbar).

## Beispiele

**Alarmanlage:** fertiges Skript für den JavaScript-Adapter, passend zur Kachel „Alarmanlage“ des Wandpanels: [Anleitung](docs/alarmanlage.md), [Skript](examples/alarmanlage.js).

```js
// Klingel: Panel im Flur aufwecken, Meldung zeigen und auf die Kamera-Seite springen
on({ id: 'hm-rpc.0.klingel.PRESS_SHORT', val: true }, () => {
    setState('esp32-4848s040.0.a1b2c3.control.toast', 'Es hat geklingelt');
    setState('esp32-4848s040.0.a1b2c3.control.page', 3);
});

// Matrix-Regen auf allen Geräten, wenn die Haustür aufgeht (30 s, mit Text)
on({ id: 'hm-rpc.0.haustuer.STATE', val: true }, () => {
    setState('esp32-4848s040.0.matrix.duration', 30);
    setState('esp32-4848s040.0.matrix.text', 'WILLKOMMEN');
    setState('esp32-4848s040.0.matrix.active', true);
});

// Nachts dunkel: Panel aus, Statusdisplay aus, morgens wieder an
schedule('0 23 * * *', () => {
    setState('esp32-4848s040.0.a1b2c3.control.screen', false);
    setState('esp32-4848s040.0.c0ffee.display.power', false);
});
schedule('0 6 * * *', () => setState('esp32-4848s040.0.c0ffee.display.power', true));

// Hinweis am Statusdisplay, wenn die Waschmaschine fertig ist
on({ id: 'shelly.0.waschmaschine.fertig', val: true }, () => {
    setState('esp32-4848s040.0.c0ffee.text.prio', 'Waschmaschine fertig');
});
```

## Umzug vom Adapter statusdisplay

Der Adapter [statusdisplay](https://github.com/Lowtec192/ioBroker.statusdisplay) wird nicht weiterentwickelt; hier kann er alles und mehr.

1. Display-Firmware auf **3.35** bringen (Web-Oberfläche → System → Online-Update).
2. In dieser Instanz unter *Geräte* auf **Aus Adapter statusdisplay übernehmen** klicken. Das Display bekommt eine Zeile, und die Tabelle „Werte senden“ des alten Adapters landet als Datenpunkt direkt an den Diensten des Displays. Den API-Schlüssel bzw. das Passwort gibt der alte Adapter nicht heraus: Ist am Display eine Anmeldung eingeschaltet, Schlüssel oder Passwort in der Zeile eintragen, speichern und den Knopf noch einmal drücken.
3. Speichern, prüfen, dann die Instanz `statusdisplay.0` löschen.
4. Skripte und Visualisierungen umstellen – die Pfade ändern sich so:

| bisher (`statusdisplay.0.…`) | jetzt (`esp32-4848s040.0.<seriennummer>.…`) |
|---|---|
| `info.connection` | `info.connected` |
| `info.host` (Hostname) | `info.name` |
| `info.heap` (Byte) | `info.heapFree` (kB) |
| `info.heapBlock` (Byte) | `info.heapBlock` (kB) |
| `control.reboot` | `control.restart` |
| `matrix.*` | `esp32-4848s040.0.matrix.*` (für alle Geräte, ohne Seriennummer) |
| alles andere, z. B. `display.mode`, `text.prio`, `alerts.ack`, `timer.start` | gleicher Name unter der Seriennummer |

Neu sind `info.type`, `info.websocket`, `info.datapoints` und `control.brightness` (Helligkeit in %).


## So funktioniert die Verbindung

Der Adapter hält je Gerät eine WebSocket-Verbindung auf Port 81 offen und verbindet sich nach Abbrüchen selbst neu (5 s, dann langsam bis 60 s). Das Protokoll ist in der [README der Panel-Firmware](https://github.com/Lowtec192/ESP32-4848S040#websocket-port-81-f%C3%BCr-den-iobroker-adapter) beschrieben; das Statusdisplay spricht dieselben Nachrichten (`hello`, `info`, `ids`, `vals`/`val`, `set`, `objq`/`objr`) und zusätzlich `poke` („Zustand hat sich geändert“). Die Anmeldung schickt den API-Schlüssel und – beim Statusdisplay – Benutzer/Passwort mit.

REST (Port 80) nutzt der Adapter beim Panel nur für Systemwerte, Helligkeit, Relais, Neustart und Update. Beim Statusdisplay kommt der ganze Zustand aus `GET /api/status`, und Befehle gehen über `/api/cmd`, `/api/text`, `/api/beep`, `/api/timer`, `/api/waste`, `/api/online` und `/api/reboot`. Anfragen an ein Gerät laufen nacheinander, nie gleichzeitig.

## Changelog

### 0.8.0 (2026-12-23)

- Notfallebene für Zeitpläne: im Adapter sperren und freigeben (alle eines Panels oder einzeln), auch wenn das Panel kaputt ist – im Reiter **Zeitpläne** oder über die neuen Datenpunkte `schedules.enabled` und `schedules.<id>.enabled`; dazu `schedules.<id>.next`
- Reiter **Zeitpläne**: Zeitplan aus dem Panel löschen, gespeicherte Zeitpläne eines Panels vergessen

### 0.7.1 (2026-12-23)

- Neuer Reiter **Zeitpläne** in den Adapter-Einstellungen: alle Zeitpläne der Panels mit Regeln, Zustand und nächster Schaltung (die als Nächstes fällige Regel fett)

### 0.7.0 (2026-12-23)

- Zeitpläne der Kacheln ausführen (Panel-Firmware 0.26.0): Uhrzeit oder Sonnenauf-/-untergang je Wochentag; der Adapter schaltet auch, wenn das Panel aus ist, und meldet die nächsten Schaltzeiten ans Panel. Neu: `info.schedules`

### 0.6.0 (2026-12-19)

- Neue Kachel „Bild“ (Panel-Firmware 0.25.0): Der Adapter holt das Bild zu einem Datenpunkt, verkleinert es auf die Kachel und schickt es dem Panel
- Sehr lange Texte (über 2000 Zeichen, z. B. Bilder als `data:`-URL) gehen nur noch gekürzt ans Panel, viele Werte in mehreren Nachrichten. Bisher konnte beides die Verbindung abreißen lassen

### 0.5.3 (2026-12-18)

- „Update verfügbar“ stimmt jetzt sofort nach dem Verbinden und nach einem Update des Panels. Bisher blieb der Datenpunkt nach einem Neustart des Adapters manchmal bis zu 6 Stunden leer oder veraltet

### 0.5.2 (2026-12-18)

- Hintergrundbilder im Designer des Panels aus den Bildern in ioBroker wählen, für alle oder einzelne Seiten (Panel-Firmware 0.19.1)

### 0.5.1 (2026-12-18)

- Diashow: hochgeladene Bilder erscheinen jetzt in der Liste, bis 30 MB je Bild (vorher lehnte der Admin alles über 2 MB ab), dazu eine Übersicht der verwendeten und der nicht verwendbaren Bilder

### 0.5.0 (2026-12-18)

- Speicher für die Wandpanels ab Panel-Firmware 0.19.0: automatische Sicherung, Verläufe in einer SQLite-Datenbank (Datenquelle für eCharts, `getHistory`), Diashow, Ereignisprotokoll, Firmware-Updates über den Adapter
- Neue Reiter *Verläufe*, *Sicherungen*, *Diashow*, *Protokoll*; Einstellungen je Datenpunkt am Zahnrad
- `control.backup`, `info.lastBackup`, `info.lastEvent`
- Panda Touch wird erkannt (`info.board`)

### 0.4.0 (2026-12-17)

- Statusdisplays (MAX7219, Firmware Lowtec192/Statusdisplay) als zweiter Gerätetyp, je Gerät unter der Seriennummer: alle Werte und Befehle des bisherigen Adapters statusdisplay
- Ab Display-Firmware 3.35: Datenpunkte für Dienste und Taster wählt man am Display (Suche im Objektbaum über den Adapter), Werte gehen sofort per WebSocket, Taster setzen Datenpunkte ohne Skript, Änderungen am Display kommen sofort
- Gemeinsames Grundgerüst für alle Geräte: `info.type`, `info.board`, `info.lastError`, `control.brightness` in %
- Geräte-Tabelle mit Typ (automatisch/Wandpanel/Statusdisplay) und Benutzer/Passwort, mDNS findet beide Typen
- Knopf „Aus Adapter statusdisplay übernehmen“ (Display und Tabelle „Werte senden“)
- `matrix.group`: Regen nur für eine Gruppe, z. B. `rack`

### 0.3.0 (2026-12-12)

- Matrix-Regen: Kanal `matrix` startet/stoppt den gemeinsamen Regen auf allen Geräten per UDP und zeigt Starts der Geräte und die Teilnehmer an (Panel-Firmware 0.8.0)
- Einstellungen im neuen Reiter „Matrix-Regen“ (Multicast/Broadcast, Netzname)

### 0.2.0 (2026-12-11)

- Datenpunkt-Auswahl im Designer des Panels: Suche im Objektbaum mit Räumen, Kanälen und Typen
- Patsch-Geste als `control.palm` und `info.lastPalm`
- benötigt für beides Panel-Firmware 0.7.0

### 0.1.0 (2026-12-10)

- Erste Version: mehrere Panels je Instanz, Werte und Bedienung per WebSocket, Steuerung des Panels, Suche per mDNS (Panel-Firmware 0.6.1)

## Lizenz

GNU GPL v3.0, siehe `LICENSE`.

Copyright (c) 2026 Lowtec &lt;github@lowtec-tutorials.de&gt;
