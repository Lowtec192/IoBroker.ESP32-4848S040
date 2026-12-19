# Alarmanlage mit dem Wandpanel

Das Skript [`examples/alarmanlage.js`](../examples/alarmanlage.js) macht aus den Fensterkontakten, Bewegungs- und Rauchmeldern in ioBroker eine einfache Alarmanlage. Bedient wird sie über die Kachel „Alarmanlage“ des Wandpanels (Firmware ab 0.24.1).

> Das ist eine Smart-Home-Lösung und keine zertifizierte Einbruchmeldeanlage. Rauchmelder müssen weiterhin selbst laut werden.

## Einrichten

1. Im JavaScript-Adapter ein neues JS-Skript anlegen und den Inhalt von `alarmanlage.js` einfügen.
2. Oben im Block `CONFIG` eintragen, was vorhanden ist:
   - `kontaktOrdner`: Ordner, dessen Logik-Datenpunkte (`true` = offen) alle als Fenster- und Türkontakte gelten. Leer lassen, wenn es keinen solchen Ordner gibt
   - `melder`: einzelne Melder mit Gruppe `huelle` (Fenster, Türen), `innen` (Bewegung) oder `immer` (Rauch, Wasser, auch unscharf)
   - `sirene`, `licht`: was bei Alarm geschaltet wird
   - `discordKanal`, `telegram`: Nachrichten
3. Skript starten. Im Log steht, welche Melder es gefunden hat und welchen Zustand sie gerade haben.

Zum Ausprobieren `probebetrieb: true` setzen: Dann bleiben Sirene und Licht aus, und Nachrichten beginnen mit „PROBE“. Danach wieder auf `false` stellen.

## Kachel im Designer

Das Skript legt seine Datenpunkte unter `0_userdata.0.alarmanlage` an:

| Feld | Datenpunkt |
|---|---|
| Befehl | `0_userdata.0.alarmanlage.befehl` |
| Rückmeldung: Zustand | `0_userdata.0.alarmanlage.zustand` |
| Alarm ausgelöst | `0_userdata.0.alarmanlage.ausgeloest` |
| Restzeit in Sekunden | `0_userdata.0.alarmanlage.restzeit` |
| Offene Melder | `0_userdata.0.alarmanlage.offen` |
| Störung | `0_userdata.0.alarmanlage.stoerung` |

Die Schaltzustände passen schon zur Vorgabe der Kachel: 0 unscharf, 1 extern, 2 intern, 3 Nacht, 9 wird scharf. Unter *Einstellungen → Zugang* sollte eine PIN gesetzt sein, sonst geht das Unscharfschalten ohne.

## So verhält sie sich

- **Extern:** 45 s zum Gehen, 30 s zum Unscharfschalten beim Heimkommen, überwacht auch die Bewegungsmelder. **Intern** und **Nacht** sind sofort scharf und überwachen nur Fenster und Türen. Zeiten und Gruppen stehen in `modi`.
- **Eingang:** Die 30 s gelten für Kontakte, deren Name zu `eingang` passt („Haust…“, „Wohnungst…“, „Eingang“), und für Melder mit `verzoegert: true`. Alles andere löst sofort aus.
- **Umschalten:** Solange die Anlage scharf ist, nimmt sie nur „unscharf“ an. Sonst ließe sich der Alarm ohne PIN durch einen Wechsel auf „intern“ verhindern.
- **Offene Fenster** werden beim Scharfschalten gemeldet und übersprungen. Wird eins geschlossen, ist es wieder dabei.
- **Alarm:** Die Sirene läuft höchstens 3 Minuten am Stück. Die Anzeige bleibt, bis unscharf geschaltet wird.
- **Neustart:** Die Anlage macht dort weiter, wo sie war. Was in der Zwischenzeit geöffnet wurde, löst aus.

## Grenzen

- Ohne Kontakt an der Wohnungstür oder Bewegungsmelder bleibt unbemerkt, wenn jemand durch die Tür kommt.
- Die PIN schützt nur am Panel. Wer in ioBroker schreiben darf, kann auch ohne sie unscharf schalten.
- Fällt der ioBroker-Rechner, der Funk oder der Strom aus, gibt es keinen Alarm.

---

Alarmanlage · entwickelt von Lowtec zusammen mit Claude (Anthropic)
