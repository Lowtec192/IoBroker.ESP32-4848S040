'use strict';

/*
 * Gerätetyp "statusdisplay": MAX7219-Statusdisplay (Lowtec192/Statusdisplay, Seeed XIAO ESP32-C6/S3).
 *
 *   - REST: alle <sdInterval> s GET /api/status -> Datenpunkte unter <seriennummer>.*
 *     (früher Adapter statusdisplay, gleiche Kanäle: display, text, alerts, services, sensors, slaves,
 *     weather, waste, timer, buttons, printers)
 *   - WebSocket (Port 81, ab Display-Firmware 3.35) über die Klasse Panel: das Display meldet, welche
 *     Datenpunkte seine Dienste und Taster brauchen (ids), bekommt deren Werte (vals/val), Taster setzen
 *     Datenpunkte (set), Datenpunkt-Suche aus der Web-Oberfläche (objq), und "poke" holt den Status sofort
 *   - Befehle über die beschreibbaren Datenpunkte -> /api/cmd, /api/text, /api/beep, /api/timer, ...
 */

const MODES = { auto: 'Automatik', clock: 'Uhr', overview: 'Übersicht', news: 'Nachrichten', off: 'Aus' };
const BEEPS = { info: 'Info', ok: 'OK', fehler: 'Fehler', stoerung: 'Störung', alarm: 'Alarm' };
const SVC_STATUS = { ok: 'ok', warn: 'Warnung', err: 'Fehler' };
const LED_COLORS = { r: 'rot', g: 'grün', b: 'blau', y: 'gelb', w: 'weiß' };
const PRINTER_STATES = {
    standby: 'bereit',
    printing: 'druckt',
    paused: 'pausiert',
    complete: 'fertig',
    cancelled: 'abgebrochen',
    error: 'Fehler',
};
/** Lauftext-Tempo (ms pro Pixel), wie SCROLL_MIN/SCROLL_MAX in der Firmware */
const SCROLL_MIN = 10;
const SCROLL_MAX = 120;

/**
 * @param {ioBroker.CommonType} type Typ
 * @param {string} role Rolle
 * @param {string} name Name
 * @param {Partial<ioBroker.StateCommon>} [extra] weitere Angaben
 * @returns {ioBroker.SettableStateObject} Objekt
 */
function st(type, role, name, extra) {
    return { type: 'state', common: { name, type, role, read: true, write: false, ...(extra || {}) }, native: {} };
}
const rw = { write: true };
/**
 * @param {string} name Name
 * @param {string} [desc] Beschreibung
 */
const button = (name, desc) => st('boolean', 'button', name, { read: false, write: true, ...(desc ? { desc } : {}) });
const ch = name => ({ type: 'channel', common: { name }, native: {} });

/** Datenpunkte nur beim Statusdisplay (relativ zu <instanz>.<seriennummer>); info.* und control.* (Grundgerüst) in main.js */
const SD_OBJECTS = {
    'info.build': st('string', 'text', 'Firmware erstellt'),
    'info.heapBlock': st('number', 'value', 'Größter freier Block', { unit: 'kB' }),
    'info.load': st('number', 'value', 'Last der Hauptschleife', { unit: '%' }),
    'info.fps': st('number', 'value', 'Bilder je Sekunde', { unit: 'fps' }),
    'info.role': st('string', 'text', 'Rolle im Verbund', {
        states: { master: 'Master', slave: 'Slave', solo: 'Einzeln' },
    }),
    'info.websocket': st('boolean', 'indicator.connected', 'WebSocket verbunden (Firmware ab 3.35)', { def: false }),
    'control.refresh': button('Jetzt abfragen'),

    display: ch('Anzeige'),
    'display.power': st('boolean', 'switch.power', 'Display an', {
        ...rw,
        desc: 'false = Modus "Aus", true = letzter Modus (sonst Automatik)',
    }),
    'display.mode': st('string', 'state', 'Modus', { ...rw, states: MODES }),
    'display.lit': st('boolean', 'indicator', 'LEDs leuchten', {
        desc: 'false auch, wenn der Zeitplan das Display gerade ausschaltet',
    }),
    'display.screen': st('string', 'text', 'Aktuelle Ansicht'),
    'display.brightness': st('number', 'level.brightness', 'Helligkeit (Stufe)', {
        ...rw,
        min: 0,
        max: 15,
        step: 1,
        desc: 'Stufe 0..15 wie am Display; Schreiben setzt eine feste Helligkeit (Zeitplan pausiert). In % siehe control.brightness',
    }),
    'display.brightnessAuto': st('boolean', 'switch', 'Helligkeit automatisch (Zeitplan)', rw),
    'display.page': st('number', 'value', 'Aktuelle Seite'),
    'display.scheduleOff': st('boolean', 'indicator', 'Vom Zeitplan ausgeschaltet'),
    'display.scheduleRule': st('number', 'value', 'Aktive Zeitplan-Regel', {
        desc: '-1 = Grundhelligkeit, sonst Regel-Nr. ab 0',
    }),
    'display.servicesOn': st('boolean', 'switch.enable', 'Dienste anzeigen', rw),
    'display.textOn': st('boolean', 'switch.enable', 'Lauftexte aktiv', rw),
    'display.rssOn': st('boolean', 'switch.enable', 'Nachrichten (RSS) aktiv', rw),
    'display.scrollSpeed': st('number', 'level', 'Lauftext-Tempo', {
        ...rw,
        unit: 'ms/px',
        min: SCROLL_MIN,
        max: SCROLL_MAX,
        step: 1,
        desc: 'Millisekunden pro Pixel - kleiner = schneller; gilt für alle Texte ohne eigenes Tempo',
    }),

    text: ch('Texte'),
    'text.ticker': st('string', 'text', 'Lauftext senden', { ...rw, desc: 'Text einmal durchlaufen lassen' }),
    'text.running': st('string', 'text', 'Gerade laufender Text'),
    'text.prio': st('string', 'text', 'Prioritätstext', { ...rw, desc: 'Bleibt stehen bis gelöscht; leer = löschen' }),
    'text.prioBlink': st('boolean', 'switch', 'Prioritätstext blinkt', { ...rw, def: false }),
    'text.clear': button('Lauftexte löschen', 'Warteschlange und laufenden Text verwerfen'),

    alerts: ch('Störungen'),
    'alerts.pending': st('boolean', 'indicator.alarm', 'Unquittierte Störung'),
    'alerts.count': st('number', 'value', 'Anzahl Störungen'),
    'alerts.text': st('string', 'text', 'Störungen (Text)'),
    'alerts.list': st('string', 'json', 'Störungen (JSON)'),
    'alerts.alarm': st('boolean', 'indicator.alarm', 'Alarm (Geruch) aktiv'),
    'alerts.ack': button('Störung quittieren', 'Summer aus, Störung als gesehen markieren'),
    'alerts.beep': st('string', 'state', 'Ton abspielen', { ...rw, states: BEEPS }),
    'alerts.melody': st('string', 'text', 'Melodie abspielen (RTTTL)', {
        ...rw,
        desc: 'Klingelton-Zeile wie "Pling:d=16,o=6,b=200:c,e,g" - nur mit passivem Summer als Melodie',
    }),

    services: ch('Dienste'),
    sensors: ch('Sensoren'),
    'sensors.alarm': st('string', 'text', 'Geruchsalarm', { desc: 'leer = kein Alarm' }),
    slaves: ch('Slaves'),
    printers: ch('Klipper-Drucker'),
    buttons: ch('Taster am Display'),

    weather: ch('Wetter (Open-Meteo)'),
    'weather.place': st('string', 'location', 'Ort'),
    'weather.temperature': st('number', 'value.temperature', 'Temperatur', { unit: '°C' }),
    'weather.feelsLike': st('number', 'value.temperature.feelslike', 'Gefühlte Temperatur', { unit: '°C' }),
    'weather.humidity': st('number', 'value.humidity', 'Luftfeuchte', { unit: '%' }),
    'weather.wind': st('number', 'value.speed.wind', 'Wind', { unit: 'km/h' }),
    'weather.gusts': st('number', 'value.speed.wind.gust', 'Böen', { unit: 'km/h' }),
    'weather.code': st('number', 'value', 'Wettercode (WMO)'),
    'weather.text': st('string', 'weather.state', 'Wetterlage'),
    'weather.icon': st('string', 'text', 'Icon am Display'),
    'weather.todayMax': st('number', 'value.temperature.max', 'Heute max.', { unit: '°C' }),
    'weather.todayMin': st('number', 'value.temperature.min', 'Heute min.', { unit: '°C' }),
    'weather.todayText': st('string', 'weather.state', 'Wetterlage heute'),
    'weather.rainProbability': st('number', 'value.precipitation.chance', 'Regenwahrscheinlichkeit heute', {
        unit: '%',
    }),
    'weather.rain': st('number', 'value.precipitation', 'Niederschlag heute', { unit: 'mm' }),
    'weather.sunrise': st('string', 'text', 'Sonnenaufgang'),
    'weather.sunset': st('string', 'text', 'Sonnenuntergang'),

    waste: ch('Müllabfuhr'),
    'waste.next': st('string', 'text', 'Nächste Abfuhr', { desc: 'Art(en), leer = keine bekannt' }),
    'waste.nextDate': st('string', 'date', 'Datum der nächsten Abfuhr'),
    'waste.days': st('number', 'value', 'Tage bis zur nächsten Abfuhr', { unit: 'd' }),
    'waste.when': st('string', 'text', 'Wann (heute/morgen/Wochentag)'),
    'waste.reminder': st('string', 'text', 'Erinnerung am Display', { desc: 'leer = keine' }),
    'waste.reminderActive': st('boolean', 'indicator', 'Erinnerung aktiv'),
    'waste.ack': button('Erinnerung quittieren'),

    timer: ch('Kurzzeit-Timer'),
    'timer.start': st('string', 'text', 'Timer starten', {
        ...rw,
        desc: 'Dauer: Zahl = Minuten, oder "90s", "5m", "1h", "4:30"; Name aus timer.name',
    }),
    'timer.name': st('string', 'text', 'Name für den nächsten Timer', { ...rw, def: '' }),
    'timer.running': st('boolean', 'indicator.working', 'Timer läuft'),
    'timer.ringing': st('boolean', 'indicator.alarm', 'Timer klingelt'),
    'timer.remaining': st('number', 'value.interval', 'Restzeit', { unit: 's' }),
    'timer.duration': st('number', 'value.interval', 'Gestartete Dauer', { unit: 's' }),
    'timer.stop': button('Timer anhalten'),
    'timer.ack': button('Klingeln beenden'),
};

/** Datenpunkte je Dienst / Sensor / Slave / Taster / Drucker */
const SVC_OBJECTS = {
    label: st('string', 'text', 'Anzeige'),
    value: st('number', 'value', 'Wert'),
    status: st('string', 'indicator', 'Zustand', { states: SVC_STATUS }),
    stale: st('boolean', 'indicator.maintenance', 'Veraltet (kein Wert mehr empfangen)'),
};
const SENSOR_OBJECTS = {
    name: st('string', 'info.name', 'Name'),
    chip: st('string', 'text', 'Sensor-Chip'),
    temperature: st('number', 'value.temperature', 'Temperatur', { unit: '°C' }),
    humidity: st('number', 'value.humidity', 'Luftfeuchte', { unit: '%' }),
    pressure: st('number', 'value.pressure', 'Luftdruck', { unit: 'hPa' }),
    gas: st('number', 'value', 'Gaswiderstand', { unit: 'kΩ' }),
    smell: st('boolean', 'indicator.alarm', 'Geruch erkannt'),
    warm: st('boolean', 'indicator', 'Gassensor eingelaufen'),
    age: st('number', 'value.interval', 'Letzter Messwert vor', { unit: 's' }),
};
const SLAVE_OBJECTS = {
    name: st('string', 'info.name', 'Name'),
    online: st('boolean', 'indicator.reachable', 'Online'),
    paired: st('boolean', 'indicator', 'Gekoppelt'),
    modules: st('number', 'value', 'Module'),
    rssi: st('number', 'value.rssi', 'Funksignal', { unit: 'dBm' }),
    firmware: st('string', 'info.firmware', 'Firmware'),
    outdated: st('boolean', 'indicator.maintenance', 'Firmware veraltet'),
    led: st('string', 'text', 'LED-Farbe', { states: LED_COLORS }),
    prio: st('string', 'text', 'Eigener Prioritätstext', {
        ...rw,
        desc: 'Nur auf diesem Display; hat dort Vorrang vor dem gemeinsamen. Leer = beenden. Blinken wie text.prioBlink',
    }),
};
const BUTTON_OBJECTS = {
    name: st('string', 'info.name', 'Name'),
    pressed: st('string', 'button', 'Gedrückt', {
        states: { short: 'kurz', long: 'lang' },
        desc: 'wird bei jedem Druck neu geschrieben (auch mit gleichem Wert) - für Skripte: on({id, change: "any"})',
    }),
    count: st('number', 'value', 'Anzahl seit dem Start'),
};
const PRINTER_OBJECTS = {
    name: st('string', 'info.name', 'Name'),
    reachable: st('boolean', 'indicator.reachable', 'Erreichbar'),
    state: st('string', 'text', 'Zustand', { states: PRINTER_STATES }),
    stateText: st('string', 'text', 'Zustand (Text)'),
    printing: st('boolean', 'indicator.working', 'Druckt gerade'),
    progress: st('number', 'value', 'Fortschritt', { unit: '%' }),
    remain: st('string', 'text', 'Restzeit'),
    file: st('string', 'text', 'Datei'),
    nozzle: st('number', 'value.temperature', 'Düse', { unit: '°C' }),
    nozzleTarget: st('number', 'value.temperature', 'Düse Soll', { unit: '°C' }),
    bed: st('number', 'value.temperature', 'Bett', { unit: '°C' }),
    bedTarget: st('number', 'value.temperature', 'Bett Soll', { unit: '°C' }),
    layer: st('number', 'value', 'Schicht'),
    layers: st('number', 'value', 'Schichten'),
    error: st('string', 'text', 'Abruffehler', { desc: 'leer = ok' }),
};
/** Feld im JSON -> Datenpunkt */
const SENSOR_FIELDS = {
    name: 'name',
    chip: 'chip',
    temp: 'temperature',
    hum: 'humidity',
    press: 'pressure',
    gas: 'gas',
    alarm: 'smell',
    warm: 'warm',
    age: 'age',
};
const PRINTER_FIELDS = {
    name: 'name',
    state: 'state',
    state_text: 'stateText',
    progress: 'progress',
    remain: 'remain',
    file: 'file',
    nozzle: 'nozzle',
    nozzle_target: 'nozzleTarget',
    bed: 'bed',
    bed_target: 'bedTarget',
    layer: 'layer',
    layers: 'layers',
};
const SLAVE_FIELDS = {
    name: 'name',
    online: 'online',
    paired: 'paired',
    modules: 'modules',
    rssi: 'rssi',
    fw: 'firmware',
    outdated: 'outdated',
    led: 'led',
    prio: 'prio',
};
const WX_FIELDS = {
    place: 'place',
    temp: 'temperature',
    feels: 'feelsLike',
    hum: 'humidity',
    wind: 'wind',
    gust: 'gusts',
    code: 'code',
    text: 'text',
    icon: 'icon',
    max: 'todayMax',
    min: 'todayMin',
    today_text: 'todayText',
    rain_prob: 'rainProbability',
    rain_mm: 'rain',
    sunrise: 'sunrise',
    sunset: 'sunset',
};

/**
 * Helligkeit: Stufe 0..15 -> %
 *
 * @param {number} l Stufe
 * @returns {number} Prozent
 */
const levelToPct = l => Math.round((Math.max(0, Math.min(15, Number(l) || 0)) * 100) / 15);
/**
 * Helligkeit: % -> Stufe 0..15
 *
 * @param {number} p Prozent
 * @returns {number} Stufe
 */
const pctToLevel = p => Math.round((Math.max(0, Math.min(100, Number(p) || 0)) * 15) / 100);

/**
 * @param {any} s Name vom Display
 * @returns {string} gültiger Teil einer Objekt-ID
 */
function cleanId(s) {
    return String(s || '')
        .replace(/[\][*,;'"`<>\\?]/g, '_')
        .replace(/[.\s]+/g, '_');
}

const bool = v => v === true || v === 1 || v === 'true' || v === '1' || v === 'on';

/** Ein Statusdisplay im Adapter: Objekte, Status, Befehle (Verbindung = Panel-Objekt in c.panel) */
class SdDevice {
    /**
     * @param {any} adapter Adapter
     * @param {any} c Kontext aus main.js (row, panel, serial, ...)
     */
    constructor(adapter, c) {
        this.a = adapter;
        this.c = c;
        /** @type {any} letzter Status */
        this.last = null;
        this.lastMode = 'auto';
        /** @type {Set<string>} angelegte Kanäle */
        this.known = new Set();
        /** @type {Map<number, number>} Tasterzähler der letzten Abfrage */
        this.btnCount = new Map();
        /** @type {Map<string, string>} Kanal-ID des Slaves -> Seriennummer */
        this.slaveSerial = new Map();
        this.objectsDone = false;
    }

    /** @param {string} rel ID relativ zum Gerät */
    id(rel) {
        return `${this.c.serial}.${rel}`;
    }

    /**
     * @param {string} rel Datenpunkt
     * @param {any} val Wert
     */
    async put(rel, val) {
        if (val === undefined) {
            return;
        }
        await this.a.setStateChangedAsync(this.id(rel), { val, ack: true });
    }

    /** Objekte des Statusdisplays anlegen (zusätzlich zum Grundgerüst) */
    async ensureObjects() {
        if (this.objectsDone) {
            return;
        }
        for (const [rel, obj] of Object.entries(SD_OBJECTS)) {
            await this.a.extendObjectAsync(this.id(rel), /** @type {any} */ (obj));
        }
        const pb = await this.a.getStateAsync(this.id('text.prioBlink'));
        if (!pb || pb.val === null) {
            await this.a.setStateAsync(this.id('text.prioBlink'), false, true);
        }
        this.objectsDone = true;
    }

    /**
     * Kanal + Datenpunkte anlegen (nur beim ersten Mal)
     *
     * @param {string} chId Kanal relativ zum Gerät, z.B. services.server
     * @param {string} name Kanalname
     * @param {Record<string, ioBroker.SettableStateObject>} defs Datenpunkte
     */
    async ensureChannel(chId, name, defs) {
        if (this.known.has(chId)) {
            return;
        }
        await this.a.extendObjectAsync(this.id(chId), { type: 'channel', common: { name }, native: {} });
        for (const [k, obj] of Object.entries(defs)) {
            await this.a.extendObjectAsync(this.id(`${chId}.${k}`), /** @type {any} */ (obj));
        }
        this.known.add(chId);
    }

    /**
     * Status vom Display in Datenpunkte schreiben (Grundgerüst info.* macht main.js)
     *
     * @param {any} s Antwort von /api/status
     */
    async apply(s) {
        this.last = s;
        if (s.mode && s.mode !== 'off') {
            this.lastMode = s.mode;
        }
        const p = (id, v) => this.put(id, v);
        await p('info.build', s.build);
        await p('info.heapBlock', typeof s.heap_block === 'number' ? Math.round(s.heap_block / 1024) : undefined);
        await p('info.role', s.role);
        await p('info.load', s.load);
        await p('info.fps', s.fps);

        await p('display.mode', s.mode);
        await p('display.power', s.mode !== undefined ? s.mode !== 'off' : undefined);
        await p('display.lit', s.on);
        await p('display.screen', s.screen);
        await p('display.brightness', s.brightness);
        await p('control.brightness', typeof s.brightness === 'number' ? levelToPct(s.brightness) : undefined);
        await p('display.brightnessAuto', s.bright_auto);
        await p('display.page', s.page);
        await p('display.scheduleOff', s.sched_off);
        await p('display.scheduleRule', s.sched_rule);
        await p('display.servicesOn', s.services_on);
        await p('display.textOn', s.text_on);
        await p('display.rssOn', s.rss_on);
        await p('display.scrollSpeed', s.scroll_ms);

        await p('text.running', s.ticker || '');
        await p('text.prio', s.prio || '');

        const faults = Array.isArray(s.faults) ? s.faults : [];
        await p('alerts.pending', !!s.faults_pending);
        await p('alerts.count', faults.length);
        await p('alerts.text', faults.map(f => f.text).join(' | '));
        await p('alerts.list', JSON.stringify(faults));
        await p(
            'alerts.alarm',
            faults.some(f => f.alarm),
        );
        await p('sensors.alarm', typeof s.alarm === 'string' ? s.alarm : '');

        for (const sv of Array.isArray(s.services) ? s.services : []) {
            const key = cleanId(sv.key);
            if (!key) {
                continue;
            }
            const c = `services.${key}`;
            await this.ensureChannel(c, sv.key, SVC_OBJECTS);
            await p(`${c}.label`, sv.label === undefined ? '' : String(sv.label));
            await p(`${c}.value`, typeof sv.v === 'number' ? sv.v : null);
            await p(`${c}.status`, sv.s || '');
            await p(`${c}.stale`, !!sv.stale);
        }
        for (const d of Array.isArray(s.sensors) ? s.sensors : []) {
            const key = cleanId(d.serial);
            if (!key) {
                continue;
            }
            const c = `sensors.${key}`;
            await this.ensureChannel(c, d.name || d.serial, SENSOR_OBJECTS);
            for (const [f, id] of Object.entries(SENSOR_FIELDS)) {
                if (d[f] !== undefined) {
                    await p(`${c}.${id}`, d[f]);
                }
            }
        }
        const w = s.weather || {};
        for (const [f, id] of Object.entries(WX_FIELDS)) {
            if (w[f] !== undefined) {
                await p(`weather.${id}`, w[f]);
            }
        }
        const ws = s.waste || {};
        await p('waste.next', ws.next || '');
        await p('waste.nextDate', ws.next_date || '');
        await p('waste.days', typeof ws.days === 'number' ? ws.days : null);
        await p('waste.when', ws.when || '');
        await p('waste.reminder', ws.reminder || '');
        await p('waste.reminderActive', !!ws.reminder);
        const tm = s.timer || {};
        await p('timer.running', !!tm.running);
        await p('timer.ringing', !!tm.ringing);
        await p('timer.remaining', tm.left || 0);
        await p('timer.duration', tm.duration || 0);

        for (const b of Array.isArray(s.buttons) ? s.buttons : []) {
            const c = `buttons.b${b.n}`;
            await this.ensureChannel(c, b.name, BUTTON_OBJECTS);
            await p(`${c}.name`, b.name);
            const before = this.btnCount.get(b.n);
            this.btnCount.set(b.n, b.count);
            // neuer Druck seit der letzten Abfrage (nicht beim ersten Mal und nicht nach einem Neustart des Displays)
            if (before !== undefined && b.count > before && b.last) {
                await this.a.setStateAsync(this.id(`${c}.pressed`), { val: b.last, ack: true });
            }
            await p(`${c}.count`, b.count);
        }
        for (const d of Array.isArray(s.klipper) ? s.klipper : []) {
            const key = cleanId(String(d.name || '').toLowerCase());
            if (!key) {
                continue;
            }
            const c = `printers.${key}`;
            await this.ensureChannel(c, d.name, PRINTER_OBJECTS);
            await p(`${c}.reachable`, !!d.reachable);
            await p(`${c}.error`, d.error || '');
            await p(`${c}.printing`, d.state === 'printing');
            for (const [f, id] of Object.entries(PRINTER_FIELDS)) {
                if (d[f] !== undefined) {
                    await p(`${c}.${id}`, d[f]);
                }
            }
            if (d.state !== 'printing' && d.state !== 'paused') {
                await p(`${c}.remain`, '');
            }
        }
        for (const d of Array.isArray(s.slaves) ? s.slaves : []) {
            const key = cleanId(d.serial);
            if (!key) {
                continue;
            }
            const c = `slaves.${key}`;
            this.slaveSerial.set(key, String(d.serial));
            await this.ensureChannel(c, d.name || d.serial, SLAVE_OBJECTS);
            for (const [f, id] of Object.entries(SLAVE_FIELDS)) {
                if (d[f] !== undefined) {
                    await p(`${c}.${id}`, d[f]);
                }
            }
        }
    }

    /**
     * Was ein erfolgreicher Befehl geändert hat, sofort merken (Folgebefehle brauchen den neuen Stand)
     *
     * @param {Record<string, any>} patch geänderte Felder wie in /api/status
     */
    remember(patch) {
        this.last = { ...(this.last || {}), ...patch };
        if (patch.mode && patch.mode !== 'off') {
            this.lastMode = patch.mode;
        }
    }

    /**
     * Befehl über einen Datenpunkt des Statusdisplays
     *
     * @param {string} key ID relativ zum Gerät, z. B. display.mode
     * @param {any} val geschriebener Wert
     * @returns {Promise<any>} Wert zum Bestätigen (undefined = nicht bestätigen)
     */
    async command(key, val) {
        const rest = (path, body) => this.c.panel.rest(path, body);
        const cmd = body => rest('/api/cmd', body);
        switch (key) {
            case 'display.power': {
                const on = bool(val);
                const mode = on ? this.lastMode || 'auto' : 'off';
                await cmd({ mode });
                this.remember({ mode });
                return on;
            }
            case 'display.mode': {
                const mode = String(val || '').toLowerCase();
                if (!MODES[mode]) {
                    throw new Error(`unbekannter Modus (erlaubt: ${Object.keys(MODES).join(', ')})`);
                }
                await cmd({ mode });
                this.remember({ mode });
                return mode;
            }
            case 'display.brightness':
            case 'control.brightness': {
                const n = Math.round(Number(val));
                if (!Number.isFinite(n)) {
                    throw new Error(key === 'display.brightness' ? 'Zahl 0..15 erwartet' : 'Zahl 0..100 erwartet');
                }
                const b = key === 'display.brightness' ? Math.min(15, Math.max(0, n)) : pctToLevel(n);
                await cmd({ brightness: b });
                this.remember({ brightness: b, bright_auto: false });
                await this.put(
                    key === 'display.brightness' ? 'control.brightness' : 'display.brightness',
                    key === 'display.brightness' ? levelToPct(b) : b,
                );
                return key === 'display.brightness' ? b : Math.min(100, Math.max(0, n));
            }
            case 'display.brightnessAuto': {
                if (bool(val)) {
                    await cmd({ brightness: -1 });
                } else {
                    const cur = this.last && typeof this.last.brightness === 'number' ? this.last.brightness : 8;
                    await cmd({ brightness: cur });
                }
                return bool(val);
            }
            case 'display.servicesOn':
                await cmd({ services_on: bool(val) });
                return bool(val);
            case 'display.textOn':
                await cmd({ text_on: bool(val) });
                return bool(val);
            case 'display.rssOn':
                await cmd({ rss_on: bool(val) });
                return bool(val);
            case 'display.scrollSpeed': {
                const n = Math.round(Number(val));
                if (!Number.isFinite(n)) {
                    throw new Error(`Zahl ${SCROLL_MIN}..${SCROLL_MAX} erwartet (ms pro Pixel)`);
                }
                const v = Math.min(SCROLL_MAX, Math.max(SCROLL_MIN, n));
                await cmd({ scroll_ms: v });
                this.remember({ scroll_ms: v });
                return v;
            }
            case 'text.ticker': {
                const t = val === null || val === undefined ? '' : String(val);
                if (t.trim()) {
                    await rest('/api/text', { text: t });
                }
                return t;
            }
            case 'text.prio': {
                const t = val === null || val === undefined ? '' : String(val);
                if (t.trim()) {
                    const blink = await this.a.getStateAsync(this.id('text.prioBlink'));
                    await rest('/api/text', { text: t, prio: true, blink: !!(blink && blink.val) });
                    this.remember({ prio: t, prio_blink: !!(blink && blink.val) });
                } else {
                    await cmd({ prio_clear: true });
                    this.remember({ prio: '', prio_blink: false });
                }
                return t;
            }
            case 'text.prioBlink': {
                const b = bool(val);
                // läuft gerade ein Prioritätstext, gleich mit der neuen Einstellung zeigen
                if (this.last && this.last.prio) {
                    await rest('/api/text', { text: this.last.prio, prio: true, blink: b });
                    this.remember({ prio_blink: b });
                }
                return b;
            }
            case 'text.clear':
                await cmd({ clear: true });
                return true;
            case 'alerts.ack':
                await rest('/api/beep', { ack: true });
                return true;
            case 'alerts.beep': {
                const name = String(val || '').toLowerCase();
                if (!BEEPS[name]) {
                    throw new Error(`unbekannter Ton (erlaubt: ${Object.keys(BEEPS).join(', ')})`);
                }
                await rest('/api/beep', { play: name });
                return name;
            }
            case 'alerts.melody': {
                const t = val === null || val === undefined ? '' : String(val).trim();
                if (t) {
                    await rest('/api/beep', { rtttl: t });
                }
                return t;
            }
            case 'timer.name':
                return val === null || val === undefined ? '' : String(val);
            case 'timer.start': {
                if (val === null || val === undefined || String(val).trim() === '') {
                    return undefined;
                }
                const nm = await this.a.getStateAsync(this.id('timer.name'));
                const name = nm && nm.val ? String(nm.val) : '';
                const body = typeof val === 'number' ? { min: val, name } : { time: String(val).trim(), name };
                await rest('/api/timer', body);
                return typeof val === 'number' ? String(val) : String(val).trim();
            }
            case 'timer.stop':
                await rest('/api/timer', { action: 'stop' });
                return true;
            case 'timer.ack':
                await rest('/api/timer', { action: 'ack' });
                return true;
            case 'waste.ack':
                await rest('/api/waste', { action: 'ack' });
                return true;
            case 'control.updateCheck':
                await rest('/api/online', { action: 'check' });
                return true;
            case 'control.updateInstall': {
                const r = await rest('/api/online', { action: 'install' });
                this.a.log.info(`${this.c.label()}: Firmware-Update ${(r && r.msg) || 'gestartet'}`);
                return true;
            }
            case 'control.restart':
                this.a.log.info(`${this.c.label()}: Neustart ausgelöst`);
                await rest('/api/reboot', {});
                return true;
            default: {
                const m = /^slaves\.([^.]+)\.prio$/.exec(key);
                if (m) {
                    // eigener Prio-Text nur für diesen Slave
                    const serial = this.slaveSerial.get(m[1]) || m[1];
                    const t = val === null || val === undefined ? '' : String(val);
                    if (t.trim()) {
                        const blink = await this.a.getStateAsync(this.id('text.prioBlink'));
                        await rest('/api/text', { text: t, prio: true, blink: !!(blink && blink.val), zone: serial });
                    } else {
                        await cmd({ prio_clear: serial });
                    }
                    return t;
                }
                return undefined;
            }
        }
    }
}

module.exports = {
    SdDevice,
    SD_OBJECTS,
    levelToPct,
    pctToLevel,
    cleanId,
    MODES,
};
