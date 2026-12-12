![Logo](admin/esp32-4848s040.png)

# ioBroker.esp32-4848s040

Adapter für das **Wandpanel** (GUITION ESP32-4848S040) mit der Firmware aus [Lowtec192/ESP32-4848S040](https://github.com/Lowtec192/ESP32-4848S040). Die Seiten entstehen im Designer der Web-Oberfläche des Panels; der Adapter sorgt dafür, dass die Kacheln die ioBroker-Werte zeigen und Bedienungen in ioBroker ankommen.

- **Automatisch abonniert:** Das Panel meldet, welche Datenpunkte seine Kacheln brauchen. Genau diese abonniert der Adapter und schickt jede Änderung sofort per WebSocket. Nach einer Layout-Änderung im Designer passt sich das ohne Zutun an.
- **Bedienung:** Tippen, Regler, Thermostat usw. am Panel setzen den Datenpunkt als Befehl (`ack=false`). Der Text vom Panel wird passend zu `common.type` umgewandelt (Zahl mit Komma, Wahrheitswert, Grenzen `min`/`max`).
- **Steuerung des Panels:** Seite, Bildschirm an/aus, Helligkeit, Meldung einblenden, Relais, Neustart, Firmware-Update.
- **Mehrere Panels je Instanz**, Suche im Netz per mDNS.
- **Datenpunkt-Auswahl im Designer** (ab Panel-Firmware 0.7.0): Der Knopf „Auswählen“ neben jedem ID-Feld durchsucht den Objektbaum über den Adapter – nach ID, Name, Kanal und Raum, auf Wunsch nur passende Typen. Einheit und Grenzen werden mit übernommen.
- **Patsch-Geste** (ab 0.7.0): Drückt jemand mit der flachen Hand auf das Panel, wird `control.palm` für eine Sekunde `true`.
- **Matrix-Regen** (ab Adapter 0.3.0): startet und stoppt den gemeinsamen „digitalen Regen“ auf allen Geräten (Wandpanels ab Firmware 0.8.0, Bedienteil, Statusdisplays) über `matrix.active` und meldet, wenn ein Gerät ihn startet.

Voraussetzung: **Panel-Firmware 0.6.1 oder neuer**, für Datenpunkt-Auswahl und Patsch-Geste 0.7.0 (ältere ab 0.4 gehen, melden Zustand und Seitennamen aber nur eingeschränkt), js-controller ≥ 6.0.11, Admin ≥ 7.0.23, Node.js ≥ 20.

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

### Panels

| Feld | Bedeutung |
|---|---|
| Aktiv | Zeile vorübergehend abschalten, ohne sie zu löschen |
| Name | Optional, sonst nimmt der Adapter den Namen aus dem Panel |
| IP-Adresse oder Hostname | Feste IP ist am zuverlässigsten; `wandpanel-a1b2c3.local` geht auch ohne Avahi auf dem ioBroker-Rechner |
| API-Schlüssel | Nur, wenn dieses Panel einen anderen Schlüssel hat als unter *Optionen* eingetragen |

**Im Netz suchen und neue Panels hinzufügen** findet Panels per mDNS und hängt neue Zeilen an (danach speichern). In Docker ohne Host-Netz klappt mDNS meist nicht – dann die IP eintragen. **Verbindung testen** fragt eine Adresse mit dem eingetragenen Schlüssel ab. Beides braucht eine laufende Instanz.

### Optionen

| Feld | Bedeutung |
|---|---|
| API-Schlüssel | Gilt für alle Panels. Nur nötig, wenn auf dem Panel unter *Einstellungen → Zugang* ein API-Schlüssel gesetzt ist. Wird verschlüsselt gespeichert. |
| Status-Intervall | Wie oft Systemwerte (WLAN, Temperatur, Speicher, SD-Karte) gelesen werden, Standard 60 s. Kachelwerte und Zustand gehen sofort. |
| Zeitlimit | für REST-Aufrufe und den Verbindungsaufbau |
| Anzeigedauer Meldung | für `control.toast` |
| Nur bestätigte Werte | Schickt nur `ack=true` ans Panel. Sonst zeigt das Panel einen Befehl sofort an, noch bevor das Gerät ihn bestätigt. |

### Matrix-Regen

| Feld | Bedeutung |
|---|---|
| Matrix-Regen aktivieren | UDP-Port 7701 öffnen (Standard an) |
| Als Broadcast senden | statt Multicast an 239.255.77.1 – falls Router oder Repeater Multicast nicht durchlassen. Muss zu den Geräten passen. |
| Netzname | leer = Standard. Mit Namen reagieren nur Geräte mit demselben Netznamen (z. B. zum Testen). |

Läuft ioBroker in **Docker**, braucht der Container das Host-Netzwerk (`network_mode: host`), sonst kommen Multicast und Broadcast nicht durch.

## Datenpunkte

Je Panel unter `esp32-4848s040.<instanz>.<seriennummer>` (letzte 3 Byte der MAC, steht auch in der Web-Oberfläche des Panels):

| Datenpunkt | Typ | Bedeutung |
|---|---|---|
| `info.connected` | boolean | Panel verbunden |
| `info.name`, `info.host`, `info.ip`, `info.serial`, `info.version` | string | Gerätedaten |
| `info.rssi`, `info.uptime`, `info.temperature`, `info.heapFree`, `info.psramFree` | number | Systemwerte |
| `info.sd`, `info.sdFree` | boolean / number | SD-Karte eingebunden, freier Platz in MB |
| `info.updateAvailable`, `info.latestVersion` | boolean / string | neue Firmware auf GitHub |
| `info.datapoints` | number | Anzahl der abonnierten Datenpunkte |
| `control.page` | number (rw) | angezeigte Seite, 0 = erste; die Seitennamen stehen in `common.states` |
| `control.pageName` | string | Name der angezeigten Seite |
| `control.screen` | boolean (rw) | Bildschirm an; `false` schaltet die Beleuchtung aus, bis jemand das Panel berührt |
| `control.sleep` | number | 0 = an, 1 = gedimmt/Bildschirmschoner, 2 = aus |
| `control.brightness` | number (rw) | Helligkeit (Einstellung), 5–100 % |
| `control.backlight` | number | aktuelle Beleuchtung in % |
| `control.wake` | button | Bildschirm aufwecken |
| `control.palm` | boolean | 1 s lang `true`, wenn jemand mit der flachen Hand auf das Panel drückt |
| `info.lastPalm` | number | Zeitpunkt der letzten Patsch-Geste |
| `control.toast` | string (rw) | Text kurz auf dem Panel einblenden |
| `control.restart` | button | Panel neu starten |
| `control.updateCheck`, `control.updateInstall` | button | Firmware aus GitHub prüfen bzw. installieren |
| `relays.1` … `relays.3` | boolean (rw) | nur bei der Relais-Variante (in der Panel-Web-Oberfläche eingeschaltet) |

`esp32-4848s040.<instanz>.info.connection` ist `true`, wenn alle aktiven Panels verbunden sind.

Für alle Geräte gemeinsam unter `esp32-4848s040.<instanz>.matrix` (Protokoll: [docs/matrix-sync.md](docs/matrix-sync.md)):

| Datenpunkt | Typ | Bedeutung |
|---|---|---|
| `matrix.active` | boolean (rw) | `true` startet den Regen auf allen Geräten, `false` stoppt ihn. Wird auch `true`, wenn ein Gerät startet, und `false` nach Ablauf oder Stopp. |
| `matrix.duration` | number (rw) | Dauer für den nächsten Start in s, 0 = bis Stopp (Standard 60) |
| `matrix.speed` | number (rw) | Tempo 25–400 % (Standard 100) |
| `matrix.density` | number (rw) | Dichte 1–100 % (Standard 60) |
| `matrix.color` | string (rw) | Grundfarbe `#rrggbb` (Standard `#00ff41`) |
| `matrix.text` | string (rw) | Text, der im Regen erscheint (höchstens 32 Byte) |
| `matrix.source` | string | wer den letzten Durchlauf gestartet hat (`ioBroker` oder Name des Geräts) |
| `matrix.devices` | string (JSON) | Geräte, die sich in den letzten 3 Minuten gemeldet haben |

### Beispiele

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

// Nachts dunkel
schedule('0 23 * * *', () => setState('esp32-4848s040.0.a1b2c3.control.screen', false));
```

## So funktioniert die Verbindung

Der Adapter hält je Panel eine WebSocket-Verbindung auf Port 81 offen und verbindet sich nach Abbrüchen selbst neu (5 s, dann langsam bis 60 s). Das Protokoll ist in der [README der Firmware](https://github.com/Lowtec192/ESP32-4848S040#websocket-port-81-f%C3%BCr-den-iobroker-adapter) beschrieben. REST (Port 80) nutzt er nur für Systemwerte, Helligkeit, Relais, Neustart und Update.

## Changelog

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
