'use strict';

/*
 * ioBroker-Adapter für Lowtecs ESP32-Geräte, mehrere je Instanz, jedes unter seiner Seriennummer:
 *
 * Wandpanel (GUITION ESP32-4848S040, Firmware Lowtec192/ESP32-4848S040), WebSocket Port 81:
 *   - das Panel meldet, welche ioBroker-IDs seine Kacheln brauchen ("info"/"ids");
 *     der Adapter abonniert genau diese Datenpunkte und schickt jede Änderung ans Panel
 *   - Bedienungen am Panel ("set") setzt der Adapter als Befehl (ack=false), passend zu common.type
 *   - Zustand (Seite, Bildschirm, Helligkeit, Relais, Update) kommt sofort per "st"
 *   Zusätzlich alle <interval> s GET /api/status für Systemwerte (WLAN, Temperatur, Speicher, SD-Karte).
 *
 * Statusdisplay (MAX7219, Firmware Lowtec192/Statusdisplay), lib/statusdisplay.js:
 *   - alle <sdInterval> s GET /api/status -> Datenpunkte (Anzeige, Störungen, Dienste, Sensoren, ...)
 *   - ab Display-Firmware 3.35 zusätzlich WebSocket wie beim Panel: Datenpunkte der Dienste und Taster
 *     (ids/vals/set), Datenpunkt-Suche aus der Web-Oberfläche (objq), "poke" = Zustand gleich abholen
 *
 * Speicher für die Wandpanels (lib/storage.js): SQLite-Datenbank mit Verläufen und Ereignisprotokoll,
 * Sicherung der Panels, Diashow, Firmware.
 *
 * Für alle gemeinsam: Matrix-Regen (UDP, lib/matrix.js), Suche per mDNS.
 */

const utils = require('@iobroker/adapter-core');
const { Panel } = require('./lib/panel');
const { discover, makeResolver } = require('./lib/mdns');
const { toPanel, fromPanel, safeId } = require('./lib/convert');
const { MatrixSync, cleanParams } = require('./lib/matrix');
const { SdDevice } = require('./lib/statusdisplay');
const { Storage } = require('./lib/storage');
const { Scheduler, extract: schedExtract, html: schedHtml } = require('./lib/scheduler');

/**
 * @param {string} sid Kennung eines Zeitplans
 * @returns {string} als Teil einer Objekt-ID
 */
const schedId = sid => String(sid).replace(/[^A-Za-z0-9_-]/g, '_');

const SLEEP = { 0: 'an', 1: 'gedimmt', 2: 'aus' };
const BOARDS = { '4848s040': 'ESP32-4848S040', pandatouch: 'BigTreeTech Panda Touch' };
const TYPES = { wandpanel: 'Wandpanel', statusdisplay: 'Statusdisplay' };
/** Datenpunkt-Zuordnungen des alten Adapters statusdisplay: Modus -> iob_mode der Firmware */
const OLD_MODES = ['auto', 'value', 'text', 'status', 'invert'];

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
const button = name => st('boolean', 'button', name, { read: false, write: true });

/** Grundgerüst jedes Geräts (relativ zu <instanz>.<seriennummer>) */
const BASE_OBJECTS = {
    info: { type: 'channel', common: { name: 'Information' }, native: {} },
    'info.connected': st('boolean', 'indicator.reachable', 'Verbunden', { def: false }),
    'info.type': st('string', 'text', 'Gerätetyp', { states: TYPES }),
    'info.name': st('string', 'info.name', 'Name des Geräts'),
    'info.host': st('string', 'info.address', 'Eingetragene Adresse'),
    'info.ip': st('string', 'info.ip', 'IP-Adresse'),
    'info.serial': st('string', 'info.serial', 'Seriennummer'),
    'info.version': st('string', 'info.firmware', 'Firmware-Version'),
    'info.board': st('string', 'text', 'Board'),
    'info.rssi': st('number', 'value.rssi', 'WLAN-Signal', { unit: 'dBm' }),
    'info.uptime': st('number', 'value.interval', 'Laufzeit seit Start', { unit: 's' }),
    'info.heapFree': st('number', 'value', 'Freier interner Speicher', { unit: 'kB' }),
    'info.updateAvailable': st('boolean', 'indicator.maintenance', 'Neue Firmware auf GitHub'),
    'info.latestVersion': st('string', 'text', 'Neueste Firmware auf GitHub'),
    'info.lastError': st('string', 'text', 'Letzter Fehler'),
    'info.schedules': st(
        'string',
        'json',
        'Zeitpläne der Kacheln (vom Adapter ausgeführt, auch wenn das Panel aus ist)',
    ),
    'info.datapoints': st('number', 'value', 'Abonnierte Datenpunkte'),
    control: { type: 'channel', common: { name: 'Steuerung' }, native: {} },
    'control.brightness': st('number', 'level.dimmer', 'Helligkeit', {
        write: true,
        min: 0,
        max: 100,
        unit: '%',
    }),
    'control.restart': button('Neu starten'),
    'control.updateCheck': button('Auf neue Firmware prüfen'),
    'control.updateInstall': button('Neue Firmware aus GitHub installieren'),
};

/** zusätzlich beim Wandpanel */
const PANEL_OBJECTS = {
    'info.temperature': st('number', 'value.temperature', 'Chip-Temperatur', { unit: '°C' }),
    'info.psramFree': st('number', 'value', 'Freier PSRAM', { unit: 'kB' }),
    'info.sd': st('boolean', 'indicator', 'SD-Karte eingebunden'),
    'info.sdFree': st('number', 'value', 'Freier Platz auf der SD-Karte', { unit: 'MB' }),
    'control.page': st('number', 'level', 'Angezeigte Seite (0 = erste)', { write: true, min: 0 }),
    'control.pageName': st('string', 'text', 'Name der angezeigten Seite'),
    'control.screen': st('boolean', 'switch', 'Bildschirm an', { write: true }),
    'control.sleep': st('number', 'value', 'Anzeige', { states: SLEEP }),
    'control.brightness': st('number', 'level.dimmer', 'Helligkeit (Einstellung)', {
        write: true,
        min: 5,
        max: 100,
        unit: '%',
    }),
    'control.backlight': st('number', 'value', 'Aktuelle Beleuchtung', { unit: '%' }),
    'control.wake': button('Bildschirm aufwecken'),
    'control.palm': st('boolean', 'indicator', 'Patsch-Geste (flache Hand), 1 s lang true', { def: false }),
    'info.lastPalm': st('number', 'date', 'Zuletzt gepatscht'),
    'control.toast': st('string', 'text', 'Meldung auf dem Panel anzeigen', { write: true, def: '' }),
    'info.lastBackup': st('number', 'date', 'Letzte Sicherung im Adapter'),
    'info.lastEvent': st('string', 'text', 'Letztes Ereignis am Panel'),
    'control.backup': button('Jetzt im Adapter sichern'),
};

/** Matrix-Regen (Kanal matrix, für alle Geräte gemeinsam) */
const MATRIX_OBJECTS = {
    matrix: { type: 'channel', common: { name: 'Matrix-Regen (alle Geräte)' }, native: {} },
    'matrix.active': st('boolean', 'switch', 'Regen läuft (true = Start, false = Stopp)', { write: true, def: false }),
    'matrix.duration': st('number', 'level', 'Dauer für den nächsten Start (0 = bis Stopp)', {
        write: true,
        unit: 's',
        min: 0,
        max: 86400,
        def: 60,
    }),
    'matrix.speed': st('number', 'level', 'Tempo', { write: true, unit: '%', min: 25, max: 400, def: 100 }),
    'matrix.density': st('number', 'level', 'Dichte', { write: true, unit: '%', min: 1, max: 100, def: 60 }),
    'matrix.color': st('string', 'level.color.rgb', 'Grundfarbe', { write: true, def: '#00ff41' }),
    'matrix.text': st('string', 'text', 'Text im Regen (höchstens 32 Byte)', { write: true, def: '' }),
    'matrix.group': st('string', 'text', 'Gruppe für den nächsten Start', {
        write: true,
        def: '*',
        desc: '* = alle Geräte, sonst z. B. rack (nur Statusdisplays im Verbund)',
    }),
    'matrix.source': st('string', 'text', 'Wer den letzten Durchlauf gestartet hat'),
    'matrix.devices': st('string', 'json', 'Teilnehmer im Netz (aus hello)'),
};

class Esp324848s040 extends utils.Adapter {
    /** @param {Partial<utils.AdapterOptions>} [options] Optionen */
    constructor(options = {}) {
        super({ ...options, name: 'esp32-4848s040' });
        /** @type {any[]} Kontext je Gerät (Zeile der Tabelle) */
        this.ctx = [];
        /** @type {Map<string, Set<any>>} ioBroker-ID -> Geräte, die sie brauchen */
        this.subs = new Map();
        /** @type {Map<string, {common: any, t: number}>} */
        this.objCache = new Map();
        this.resolver = makeResolver();
        /** @type {{t: number, list: any[], rooms: string[], adapters: string[]}|null} */
        this.idx = null;
        /** @type {MatrixSync|null} */
        this.mx = null;
        /** @type {{id: string, timer: NodeJS.Timeout|null}} laufender Durchlauf */
        this.mxRun = { id: '', timer: null };
        this.stopped = false;
        /** @type {Storage|null} */
        this.store = null;
        /** @type {Scheduler|null} */
        this.sched = null;
        /** @type {Map<string, string>} Zeitpläne je Panel, wie gespeichert */
        this.schedJson = new Map();
        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('objectChange', (id, obj) => {
            if (id === 'system.config' && obj && this.sched) {
                this.sched.setLocation(obj.common && obj.common.latitude, obj.common && obj.common.longitude);
            }
            if (this.store) {
                this.store.onObjectChange(id, obj);
            }
        });
        this.on('message', this.onMessage.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    async onReady() {
        await this.setStateAsync('info.connection', false, true);
        const cfg = this.config;
        await this.matrixSetup().catch(e => this.log.warn(`Matrix-Regen: ${e.message}`));
        const store = new Storage(this);
        await store.start().catch(e => this.log.error(`Speicher: ${e.message}`));
        this.store = store;
        await this.schedSetup().catch(e => this.log.warn(`Zeitpläne: ${e.message}`));
        /** @type {any[]} */
        const all = Array.isArray(cfg.panels) ? cfg.panels : [];
        const rows = all.filter(r => r && r.enabled !== false && String(r.host || '').trim());
        if (!rows.length) {
            this.log.warn(
                'Noch kein Gerät eingetragen – in den Einstellungen der Instanz die Adresse eintragen oder suchen lassen.',
            );
            return;
        }
        await this.subscribeStatesAsync('*');
        for (const row of rows) {
            // Zeilen ohne Typ stammen von vor 0.4.0: da gab es nur Wandpanels
            const type = TYPES[row.type] ? row.type : row.type === undefined ? 'wandpanel' : 'auto';
            const panel = new Panel({
                host: row.host,
                apiKey: row.apiKey || cfg.apiKey || '',
                user: row.user || '',
                pass: row.password || '',
                timeout: Number(cfg.timeout) || 5,
                resolve: this.resolver,
                wsPort: Number(row.wsPort) || 81, // nur für Tests, nicht in der Oberfläche
            });
            const c = {
                row,
                type,
                panel,
                serial: '',
                objectsDone: false,
                ids: new Set(),
                titles: [],
                relays: 0,
                pollTimer: null,
                lastErr: '',
                board: '',
                version: '',
                store: 0, // Panel kann den Speicher des Adapters nutzen (ab Firmware 0.19.0)
                /** @type {SdDevice|null} */
                sd: null,
                online: false, // Statusdisplay: per REST erreichbar
                failStreak: 0,
                polling: false,
                pollAgain: false,
                wsWarned: false,
                label: () => row.name || (panel.info && panel.info.name) || row.host,
            };
            this.ctx.push(c);
            this.wire(c);
            this.startDevice(c);
        }
    }

    /**
     * Gerät starten: Wandpanel per WebSocket, Statusdisplay per REST (WebSocket folgt), sonst erst Typ erkennen
     *
     * @param {any} c Kontext
     */
    startDevice(c) {
        if (this.stopped) {
            return;
        }
        if (c.type === 'wandpanel') {
            c.panel.start();
        } else if (c.type === 'statusdisplay') {
            c.sd = c.sd || new SdDevice(this, c);
            this.sdPoll(c).catch(() => undefined);
        } else {
            this.detect(c).catch(() => undefined);
        }
    }

    /**
     * Gerätetyp aus /api/status lesen (Zeile mit Typ "automatisch")
     *
     * @param {any} c Kontext
     */
    async detect(c) {
        try {
            const s = await c.panel.rest('/api/status');
            const dev = s && s.device;
            if (!TYPES[dev]) {
                throw new Error('Antwort ist weder von einem Wandpanel noch von einem Statusdisplay');
            }
            c.type = dev;
            this.log.info(`${c.row.host}: erkannt als ${TYPES[dev]}`);
            this.startDevice(c);
        } catch (e) {
            if (e.message !== c.lastErr) {
                c.lastErr = e.message;
                this.log.warn(`${c.row.host}: Gerät nicht erreichbar (${e.message}) – neuer Versuch alle 30 s`);
            }
            if (!this.stopped) {
                c.pollTimer = setTimeout(() => this.detect(c).catch(() => undefined), 30000);
            }
        }
    }

    /**
     * Ereignisse eines Geräts verdrahten
     *
     * @param {any} c Kontext
     */
    wire(c) {
        const p = c.panel;
        const label = c.label;
        if (this.store) {
            this.store.wire(c);
        }
        p.on('info', async m => {
            try {
                if (c.type === 'statusdisplay') {
                    // Statusdisplay: Objekte und Zustand kommen per REST, hier nur Datenpunkte und WebSocket
                    c.wsWarned = false;
                    c.lastErr = '';
                    this.log.info(`${label()}: WebSocket verbunden (${(m.ids || []).length} Datenpunkte)`);
                    if (c.serial) {
                        await this.setStateAsync(`${c.serial}.info.websocket`, true, true);
                    }
                    await this.updateIds(c, m.ids || []);
                    return;
                }
                const serial = safeId(m.serial || c.row.host);
                if (this.ctx.some(o => o !== c && o.serial === serial)) {
                    this.log.warn(`${c.row.host}: Gerät ${serial} ist mehrfach eingetragen – nur einmal eintragen`);
                }
                c.lastErr = '';
                if (c.serial !== serial) {
                    c.objectsDone = false;
                }
                await this.ensureDevice(c, serial, m.name || `Wandpanel ${m.serial || ''}`);
                c.serial = serial; // erst jetzt: Zustandsmeldungen brauchen die Objekte
                this.log.info(
                    `${label()} verbunden (${c.row.host}, Firmware ${m.version}, ${(m.ids || []).length} Datenpunkte)`,
                );
                const pre = `${serial}.`;
                await this.setStateAsync(`${pre}info.connected`, true, true);
                await this.setStateAsync(`${pre}info.name`, String(m.name || ''), true);
                await this.setStateAsync(`${pre}info.host`, c.row.host, true);
                await this.setStateAsync(`${pre}info.ip`, p.addr.replace(/:\d+$/, ''), true);
                await this.setStateAsync(`${pre}info.serial`, String(m.serial || ''), true);
                await this.setStateAsync(`${pre}info.version`, String(m.version || ''), true);
                await this.setStateAsync(`${pre}info.board`, BOARDS[m.board || '4848s040'] || m.board, true);
                await this.setTitles(c, m.titles);
                await this.setPage(c, Number(m.page) || 0);
                await this.updateIds(c, m.ids || []);
                await this.updateConnection();
                this.poll(c);
                if (this.store) {
                    await this.store.connected(c, m);
                }
                this.schedSync(c).catch(e => this.log.warn(`${label()}: Zeitpläne – ${e.message}`));
            } catch (e) {
                this.log.error(`${label()}: ${e.message}`);
            }
        });
        p.on('ids', async m => {
            await this.setTitles(c, m.titles);
            await this.updateIds(c, m.ids || []);
            this.log.debug(`${label()}: Datenpunkte geändert, jetzt ${(m.ids || []).length}`);
            if (this.store && c.type === 'wandpanel') {
                c.fresh = false; // es gibt jetzt ein eigenes Layout
                await this.store.syncCharts(c);
                this.store.backupSoon(c, 10000);
            }
            if (c.type === 'wandpanel') {
                this.schedSync(c).catch(e => this.log.warn(`${label()}: Zeitpläne – ${e.message}`));
            }
        });
        p.on('set', (id, val) =>
            this.panelSet(c, id, val).catch(e => {
                this.log.warn(`${label()}: ${id} – ${e.message}`);
                this.setLastError(c, `${id}: ${e.message}`);
            }),
        );
        p.on('page', page => this.setPage(c, page).catch(() => undefined));
        p.on('palm', () => this.palm(c).catch(e => this.log.debug(`Patschen: ${e.message}`)));
        p.on('objq', m =>
            this.objQuery(c, m).catch(e => p.send({ t: 'objr', to: m.to, req: m.req, error: e.message })),
        );
        p.on('status', s => this.applyStatus(c, s).catch(e => this.log.debug(`Zustand: ${e.message}`)));
        p.on('poke', () => this.sdPollSoon(c, 150));
        p.on('disconnected', async () => {
            if (c.type === 'statusdisplay') {
                this.log.info(`${label()}: WebSocket getrennt – verbinde neu`);
                if (c.serial) {
                    await this.setStateAsync(`${c.serial}.info.websocket`, false, true).catch(() => undefined);
                }
                return;
            }
            this.log.info(`${label()} getrennt – verbinde neu`);
            if (c.pollTimer) {
                clearTimeout(c.pollTimer);
                c.pollTimer = null;
            }
            if (c.serial) {
                await this.setStateAsync(`${c.serial}.info.connected`, false, true).catch(() => undefined);
            }
            await this.updateConnection();
        });
        p.on('error', e => {
            const msg = e && e.message ? e.message : String(e);
            if (c.type === 'statusdisplay') {
                // ältere Display-Firmware hat keinen WebSocket: einmal erklären, dann leise
                if (!c.wsWarned) {
                    c.wsWarned = true;
                    this.log.info(
                        `${label()}: kein WebSocket (${msg}) – Datenpunkte für Dienste/Taster und die Suche gehen erst ab Display-Firmware 3.35; Werte und Befehle laufen weiter über REST`,
                    );
                }
                return;
            }
            // gleiche Meldung nicht bei jedem Neuversuch wiederholen
            if (msg !== c.lastErr) {
                c.lastErr = msg;
                this.log.warn(`${label()} (${c.row.host}): ${msg}`);
                this.setLastError(c, msg);
            }
        });
    }

    // ---------------- Zeitpläne (lib/scheduler.js) ----------------

    /** Zeitpläne laden (auch von Panels, die gerade aus sind) und die Minutenprüfung starten */
    async schedSetup() {
        this.sched = new Scheduler({
            log: this.log,
            write: (serial, plan, id, val) => this.schedWrite(serial, id, val),
            changed: serial => this.schedSend(serial),
        });
        const cfg = await this.getForeignObjectAsync('system.config').catch(() => null);
        this.sched.setLocation(cfg && cfg.common && cfg.common.latitude, cfg && cfg.common && cfg.common.longitude);
        const devs = await this.getDevicesAsync().catch(() => []);
        let n = 0;
        for (const d of devs) {
            const serial = d._id.slice(this.namespace.length + 1);
            const st = await this.getStateAsync(`${serial}.info.schedules`).catch(() => null);
            if (!st || typeof st.val !== 'string' || !st.val) {
                continue;
            }
            try {
                const plans = JSON.parse(st.val);
                if (Array.isArray(plans) && plans.length) {
                    this.sched.set(serial, plans);
                    this.schedJson.set(serial, st.val);
                    n += plans.length;
                }
            } catch {
                // kaputter Stand: kommt beim nächsten Verbinden neu
            }
        }
        if (n) {
            this.log.info(
                `Zeitpläne: ${n} geladen${this.sched.loc ? '' : ' (Standort fehlt in den Systemeinstellungen – Sonnenzeiten aus)'}`,
            );
        }
        await this.subscribeStatesAsync('*.schedules.*');
        for (const [serial, plans] of this.sched.plans) {
            await this.schedObjects(serial, plans).catch(e => this.log.warn(`Zeitpläne ${serial}: ${e.message}`));
        }
        const off = this.sched.off.size;
        if (off) {
            this.log.info(`Zeitpläne: ${off}× im Adapter gesperrt (Notfallebene)`);
        }
        this.sched.start();
    }

    /**
     * Zeitpläne aus dem Layout des Panels übernehmen
     *
     * @param {any} c Kontext
     */
    async schedSync(c) {
        if (!this.sched || c.type !== 'wandpanel' || !c.serial) {
            return;
        }
        const layout = await c.panel.rest('/api/layout');
        const plans = schedExtract(layout);
        const json = JSON.stringify(plans);
        const sched = this.sched;
        if (json !== (this.schedJson.get(c.serial) || '[]')) {
            this.schedJson.set(c.serial, json);
            await this.setStateAsync(`${c.serial}.info.schedules`, json, true);
            this.log.info(`${c.label()}: ${plans.length} Zeitplan/-pläne übernommen`);
        }
        sched.set(c.serial, plans);
        await this.schedObjects(c.serial, plans);
        this.schedSend(c.serial);
    }

    /**
     * Datenpunkte der Notfallebene: <serial>.schedules.enabled (alle) und je Plan .<sid>.enabled / .next.
     * Die Sperren gelten im Adapter, unabhängig vom Panel – auch wenn es kaputt oder aus ist.
     *
     * @param {string} serial Panel
     * @param {any[]} plans Pläne
     */
    async schedObjects(serial, plans) {
        const sched = this.sched;
        if (!sched) {
            return;
        }
        const base = `${serial}.schedules`;
        await this.extendObjectAsync(base, {
            type: 'channel',
            common: { name: 'Zeitpläne (im Adapter ausgeführt)' },
            native: {},
        });
        await this.setObjectNotExistsAsync(`${base}.enabled`, {
            type: 'state',
            common: {
                name: 'Zeitpläne dieses Panels ausführen (false = Notfall-Sperre, wirkt auch ohne Panel)',
                type: 'boolean',
                role: 'switch.enable',
                read: true,
                write: true,
                def: true,
            },
            native: {},
        });
        const all = await this.getStateAsync(`${base}.enabled`);
        if (!all || all.val === null || all.val === undefined) {
            await this.setStateAsync(`${base}.enabled`, true, true);
        }
        sched.setOff(serial, undefined, !!all && all.val === false);
        const keep = new Set();
        for (const plan of plans) {
            const id = `${base}.${schedId(plan.sid)}`;
            keep.add(id);
            await this.extendObjectAsync(id, {
                type: 'channel',
                common: { name: `${plan.label}${plan.page ? ` (Seite ${plan.page})` : ' (Schnellmenü)'}` },
                native: { sid: plan.sid },
            });
            await this.setObjectNotExistsAsync(`${id}.enabled`, {
                type: 'state',
                common: {
                    name: 'Zeitplan ausführen (false = im Adapter gesperrt, wirkt auch ohne Panel)',
                    type: 'boolean',
                    role: 'switch.enable',
                    read: true,
                    write: true,
                    def: true,
                },
                native: {},
            });
            await this.setObjectNotExistsAsync(`${id}.next`, {
                type: 'state',
                common: { name: 'Nächste Schaltung', type: 'number', role: 'date', read: true, write: false },
                native: {},
            });
            const en = await this.getStateAsync(`${id}.enabled`);
            if (!en || en.val === null || en.val === undefined) {
                await this.setStateAsync(`${id}.enabled`, true, true);
            }
            sched.setOff(serial, plan.sid, !!en && en.val === false);
        }
        // Pläne, die es im Layout nicht mehr gibt
        const chans = await this.getChannelsOfAsync(base).catch(() => []);
        for (const ch of chans) {
            const rel = ch._id.slice(this.namespace.length + 1);
            if (!keep.has(rel)) {
                const sid = ch.native && ch.native.sid;
                if (sid) {
                    sched.setOff(serial, sid, false);
                }
                await this.delObjectAsync(rel, { recursive: true });
            }
        }
    }

    /**
     * Schreiben auf <serial>.schedules[.<sid>].enabled
     *
     * @param {string} serial Panel
     * @param {string|undefined} idPart Plan-ID im Objektbaum, ohne = alle
     * @param {ioBroker.State} state Zustand
     */
    async schedEnable(serial, idPart, state) {
        const sched = this.sched;
        if (!sched) {
            return;
        }
        const on = state.val === true || state.val === 1 || state.val === 'true';
        let sid;
        let label = 'alle Zeitpläne';
        if (idPart !== undefined) {
            const plan = (sched.plans.get(serial) || []).find(p => schedId(p.sid) === idPart);
            if (!plan) {
                throw new Error('Zeitplan unbekannt');
            }
            sid = plan.sid;
            label = `„${plan.label}“`;
        }
        sched.setOff(serial, sid, !on);
        await this.setStateAsync(`${serial}.schedules${idPart !== undefined ? `.${idPart}` : ''}.enabled`, on, true);
        this.log.info(`Zeitpläne ${serial}: ${label} im Adapter ${on ? 'freigegeben' : 'gesperrt'}`);
        this.schedSend(serial);
    }

    /**
     * Nächste Schaltzeiten ans Panel (falls verbunden)
     *
     * @param {string} serial Panel
     */
    schedSend(serial) {
        if (!this.sched) {
            return;
        }
        const m = this.sched.message(serial);
        const c = this.ctx.find(x => x.serial === serial && x.panel.connected);
        if (c) {
            c.panel.send(m);
        }
        for (const plan of this.sched.plans.get(serial) || []) {
            const n = m.n[plan.sid];
            this.setStateChangedAsync(
                `${serial}.schedules.${schedId(plan.sid)}.next`,
                n ? n.ts * 1000 : null,
                true,
            ).catch(() => undefined);
        }
    }

    /**
     * Admin, Reiter „Zeitpläne“: Auswahlliste und Knöpfe
     *
     * @param {string} cmd schedList | schedAction
     * @param {any} m {key: "serial" oder "serial/sid", act: off|on|delete|forget}
     * @returns {Promise<any>} Liste bzw. {result}/{error}
     */
    async schedAdmin(cmd, m) {
        const sched = this.sched;
        if (!sched) {
            return cmd === 'schedList' ? [] : { error: 'Zeitpläne nicht verfügbar – siehe Log' };
        }
        const names = await this.deviceNames();
        const name = serial => names[serial] || serial;
        if (cmd === 'schedList') {
            const out = [];
            for (const [serial, plans] of sched.plans) {
                if (!plans.length) {
                    continue;
                }
                out.push({ value: serial, label: `${name(serial)} – alle Zeitpläne (${plans.length})` });
                for (const p of plans) {
                    out.push({
                        value: `${serial}/${p.sid}`,
                        label: `${name(serial)} – ${p.label}${p.page ? ` (Seite ${p.page})` : ' (Schnellmenü)'}`,
                    });
                }
            }
            return out;
        }
        const key = String(m.key || '');
        const [serial, sid] = key.split('/');
        const plans = sched.plans.get(serial);
        if (!serial || !plans) {
            return { error: 'Bitte oben einen Zeitplan oder ein Panel wählen' };
        }
        const plan = sid ? plans.find(p => p.sid === sid) : undefined;
        if (sid && !plan) {
            return { error: 'Zeitplan gibt es nicht mehr – Reiter neu öffnen' };
        }
        const what = plan ? `„${plan.label}“` : `alle Zeitpläne von ${name(serial)}`;
        const idPart = plan ? `.${schedId(plan.sid)}` : '';
        switch (m.act) {
            case 'off':
            case 'on':
                await this.schedEnable(
                    serial,
                    plan ? schedId(plan.sid) : undefined,
                    /** @type {any} */ ({ val: m.act === 'on' }),
                );
                return {
                    result: `${what} im Adapter ${m.act === 'on' ? 'freigegeben' : 'gesperrt'} (${serial}.schedules${idPart}.enabled)`,
                };
            case 'delete': {
                const c = this.ctx.find(x => x.serial === serial && x.panel.connected);
                if (!c) {
                    return {
                        error: 'Panel ist nicht verbunden – löschen geht nur über das Panel. Im Notfall stattdessen „Im Adapter sperren“ oder „Gespeicherte Zeitpläne vergessen“.',
                    };
                }
                const layout = await c.panel.rest('/api/layout');
                let n = 0;
                const tiles = [
                    ...(layout.pages || []).flatMap(p => p.tiles || []),
                    ...((layout.quick && layout.quick.tiles) || []),
                ];
                for (const t of tiles) {
                    if (t && t.sched && (!plan || t.sched.sid === plan.sid)) {
                        delete t.sched;
                        n++;
                    }
                }
                if (!n) {
                    return { error: 'Im Layout des Panels nicht gefunden' };
                }
                await c.panel.rest('/api/layout', layout);
                this.log.info(`${c.label()}: ${what} aus dem Layout gelöscht (Admin)`);
                await this.schedSync(c);
                return { result: `${what} gelöscht` };
            }
            case 'forget': {
                sched.remove(serial);
                this.schedJson.delete(serial);
                for (const k of [...sched.off]) {
                    if (k === serial || k.startsWith(`${serial}/`)) {
                        sched.off.delete(k);
                    }
                }
                await this.setStateAsync(`${serial}.info.schedules`, '[]', true);
                await this.delObjectAsync(`${serial}.schedules`, { recursive: true }).catch(() => undefined);
                const c = this.ctx.find(x => x.serial === serial && x.panel.connected);
                this.log.info(`Zeitpläne ${serial}: gespeicherte Zeitpläne vergessen (Admin)`);
                return {
                    result: c
                        ? 'Vergessen – das Panel ist aber verbunden und meldet seine Zeitpläne beim nächsten Verbinden wieder. Zum endgültigen Entfernen „Aus dem Panel löschen“.'
                        : `Vergessen – der Adapter schaltet für ${name(serial)} nichts mehr. Meldet sich das Panel wieder, übernimmt er dessen Zeitpläne neu.`,
                };
            }
            default:
                return { error: 'unbekannte Aktion' };
        }
    }

    /** @returns {Promise<Record<string, string>>} Gerätenamen je Seriennummer */
    async deviceNames() {
        /** @type {Record<string, string>} */
        const names = {};
        for (const d of await this.getDevicesAsync().catch(() => [])) {
            const n = d.common && d.common.name;
            names[d._id.slice(this.namespace.length + 1)] =
                typeof n === 'object' && n ? n.de || n.en || '' : String(n || '');
        }
        return names;
    }

    /** @returns {Promise<string>} Tabelle aller Zeitpläne für den Admin */
    async schedHtmlText() {
        if (!this.sched) {
            return 'Zeitpläne nicht verfügbar – siehe Log.';
        }
        const names = await this.deviceNames();
        const sched = this.sched;
        return schedHtml(sched, serial => {
            const c = this.ctx.find(x => x.serial === serial);
            return { name: names[serial] || (c && c.label()) || serial, online: !!(c && c.panel.connected) };
        });
    }

    /**
     * Schaltbefehl eines Zeitplans
     *
     * @param {string} serial Panel
     * @param {string} id Datenpunkt oder relay:N
     * @param {string} text Wert wie vom Panel
     */
    async schedWrite(serial, id, text) {
        if (id.startsWith('relay:')) {
            const c = this.ctx.find(x => x.serial === serial && x.panel.connected);
            if (!c) {
                throw new Error('Relais am Panel – Panel ist nicht verbunden');
            }
            c.panel.send({ t: 'val', id, val: text });
            return;
        }
        const common = await this.getObjectCommon(id);
        if (!common) {
            throw new Error('Datenpunkt existiert nicht');
        }
        if (common.write === false) {
            throw new Error('Datenpunkt ist schreibgeschützt (common.write = false)');
        }
        const r = fromPanel(text, common);
        if (!r.ok) {
            throw new Error(r.error);
        }
        await this.setForeignStateAsync(id, r.val, false);
    }

    /**
     * @param {any} c Kontext
     * @param {string} msg Fehlertext
     */
    setLastError(c, msg) {
        if (c.serial) {
            this.setStateAsync(`${c.serial}.info.lastError`, msg, true).catch(() => undefined);
        }
    }

    /**
     * Geräteobjekt und Datenpunkte anlegen
     *
     * @param {any} c Kontext
     * @param {string} pre Seriennummer (Objekt-Präfix)
     * @param {string} name Name aus dem Gerät
     */
    async ensureDevice(c, pre, name) {
        await this.extendObjectAsync(pre, {
            type: 'device',
            common: {
                name: c.row.name || name,
                statusStates: { onlineId: `${this.namespace}.${pre}.info.connected` },
            },
            native: { host: c.row.host, type: c.type },
        });
        if (c.objectsDone) {
            return;
        }
        const extra = c.type === 'wandpanel' ? PANEL_OBJECTS : {};
        for (const [id, obj] of Object.entries({ ...BASE_OBJECTS, ...extra })) {
            await this.extendObjectAsync(`${pre}.${id}`, /** @type {any} */ (obj));
        }
        await this.setStateAsync(`${pre}.info.type`, c.type, true);
        c.objectsDone = true;
    }

    // ---------------- Statusdisplay: REST-Abfrage ----------------

    /**
     * Status holen und verteilen; plant sich selbst neu ein
     *
     * @param {any} c Kontext
     * @param {number} [delayNext] Wartezeit bis zur nächsten Abfrage (ms)
     */
    async sdPoll(c, delayNext) {
        if (this.stopped) {
            return;
        }
        if (c.pollTimer) {
            clearTimeout(c.pollTimer);
            c.pollTimer = null;
        }
        if (c.polling) {
            c.pollAgain = true;
            return;
        }
        c.polling = true;
        try {
            const s = await c.panel.rest('/api/status');
            if (!s || typeof s !== 'object' || s.device !== 'statusdisplay') {
                throw new Error('Antwort ist nicht von einem Statusdisplay (Firmware ab 3.16 nötig)');
            }
            await this.sdApply(c, s);
            await this.sdOnline(c, true);
        } catch (e) {
            await this.sdOnline(c, false, e);
        } finally {
            c.polling = false;
        }
        if (this.stopped) {
            return;
        }
        if (c.pollAgain) {
            c.pollAgain = false;
            delayNext = 200;
        }
        const base = Math.max(2, Number(this.config.sdInterval) || 10) * 1000;
        // bei Ausfall langsamer werden (bis 60 s), damit das Log ruhig bleibt
        const wait =
            delayNext !== undefined
                ? delayNext
                : c.failStreak
                  ? Math.min(60000, base * Math.min(c.failStreak, 6))
                  : base;
        c.pollTimer = setTimeout(() => {
            c.pollTimer = null;
            this.sdPoll(c).catch(() => undefined);
        }, wait);
    }

    /**
     * Nächste Abfrage vorziehen
     *
     * @param {any} c Kontext
     * @param {number} ms Wartezeit
     */
    sdPollSoon(c, ms) {
        if (this.stopped || c.type !== 'statusdisplay') {
            return;
        }
        if (c.polling) {
            c.pollAgain = true;
            return;
        }
        if (c.pollTimer) {
            clearTimeout(c.pollTimer);
        }
        c.pollTimer = setTimeout(() => {
            c.pollTimer = null;
            this.sdPoll(c).catch(() => undefined);
        }, ms);
    }

    /**
     * Status eines Statusdisplays: Grundgerüst hier, der Rest in SdDevice
     *
     * @param {any} c Kontext
     * @param {any} s /api/status
     */
    async sdApply(c, s) {
        const serial = safeId(s.serial || c.row.host);
        if (c.serial !== serial) {
            if (this.ctx.some(o => o !== c && o.serial === serial)) {
                this.log.warn(`${c.row.host}: Gerät ${serial} ist mehrfach eingetragen – nur einmal eintragen`);
            }
            c.objectsDone = false;
            c.sd.objectsDone = false;
            c.sd.known.clear();
            await this.ensureDevice(c, serial, s.host || `Statusdisplay ${s.serial || ''}`);
            c.serial = serial;
            await c.sd.ensureObjects();
            await this.setStateAsync(`${serial}.info.websocket`, false, true);
            await this.setStateAsync(`${serial}.info.datapoints`, c.ids.size, true);
            if (s.role !== 'slave') {
                c.panel.start(); // WebSocket ab Firmware 3.35 (Slaves haben keinen)
            }
        }
        const set = (id, v) =>
            v === undefined || v === null ? undefined : this.setStateChangedAsync(`${serial}.${id}`, v, true);
        await set('info.name', s.host);
        await set('info.host', c.row.host);
        await set('info.ip', s.ip);
        await set('info.serial', String(s.serial || ''));
        await set('info.version', s.version);
        await set('info.board', s.board);
        await set('info.rssi', s.rssi);
        await set('info.uptime', s.uptime);
        await set('info.heapFree', typeof s.heap === 'number' ? Math.round(s.heap / 1024) : undefined);
        await set('info.updateAvailable', !!s.fw_latest);
        await set('info.latestVersion', s.fw_latest || '');
        await c.sd.apply(s);
    }

    /**
     * @param {any} c Kontext
     * @param {boolean} ok erreichbar
     * @param {any} [err] Fehler
     */
    async sdOnline(c, ok, err) {
        if (ok) {
            if (!c.online) {
                const v = c.sd && c.sd.last ? c.sd.last.version : '?';
                this.log.info(`${c.label()} verbunden (${c.row.host}, Statusdisplay, Firmware ${v})`);
            }
            c.failStreak = 0;
            c.online = true;
            c.lastErr = '';
        } else {
            c.failStreak++;
            const msg = err && err.message ? err.message : String(err);
            if (c.online || msg !== c.lastErr) {
                this.log.warn(`${c.label()} (${c.row.host}): ${msg}`);
            }
            c.lastErr = msg;
            c.online = false;
            this.setLastError(c, msg);
        }
        if (c.serial) {
            await this.setStateChangedAsync(`${c.serial}.info.connected`, c.online, true);
        }
        await this.updateConnection();
    }

    /**
     * @param {any} c Kontext
     * @param {string[]|undefined} titles Seitennamen
     */
    async setTitles(c, titles) {
        if (!Array.isArray(titles) || !c.serial) {
            return;
        }
        c.titles = titles.map(String);
        /** @type {Record<string,string>} */
        const states = {};
        c.titles.forEach((t, i) => (states[i] = t || `Seite ${i + 1}`));
        await this.extendObjectAsync(`${c.serial}.control.page`, {
            common: { states, max: Math.max(0, c.titles.length - 1) },
        });
    }

    /**
     * @param {any} c Kontext
     * @param {number} page Seite
     */
    async setPage(c, page) {
        if (!c.serial) {
            return;
        }
        await this.setStateChangedAsync(`${c.serial}.control.page`, page, true);
        await this.setStateChangedAsync(`${c.serial}.control.pageName`, c.titles[page] || '', true);
    }

    /**
     * Flache Hand auf dem Panel: control.palm für 1 s true
     *
     * @param {any} c Kontext
     */
    async palm(c) {
        if (!c.serial) {
            return;
        }
        this.log.debug(`${c.row.name || c.row.host}: Patsch-Geste`);
        await this.setStateAsync(`${c.serial}.info.lastPalm`, Date.now(), true);
        await this.setStateAsync(`${c.serial}.control.palm`, true, true);
        if (c.palmTimer) {
            clearTimeout(c.palmTimer);
        }
        c.palmTimer = setTimeout(() => {
            c.palmTimer = null;
            this.setStateAsync(`${c.serial}.control.palm`, false, true).catch(() => undefined);
        }, 1000);
    }

    /**
     * Index aller Datenpunkte für die Auswahl im Designer (2 min zwischengespeichert)
     *
     * @returns {Promise<{list: any[], rooms: string[], adapters: string[]}>} Index
     */
    async objIndex() {
        if (this.idx && Date.now() - this.idx.t < 120000) {
            return this.idx;
        }
        const text = n => (n && typeof n === 'object' ? n.de || n.en || Object.values(n)[0] || '' : n || '');
        const [states, channels, devices, rooms] = await Promise.all([
            this.getForeignObjectsAsync('*', 'state'),
            this.getForeignObjectsAsync('*', 'channel'),
            this.getForeignObjectsAsync('*', 'device'),
            this.getForeignObjectsAsync('enum.rooms.*', 'enum'),
        ]);
        /** @type {Record<string,string>} */
        const parents = {};
        for (const o of [...Object.values(devices || {}), ...Object.values(channels || {})]) {
            if (o && o._id) {
                parents[o._id] = String(text(o.common && o.common.name));
            }
        }
        /** @type {Record<string,string>} Mitglied -> Raum */
        const roomOf = {};
        const roomNames = [];
        for (const r of Object.values(rooms || {})) {
            const name = String(text(r && r.common && r.common.name) || '');
            if (!name) {
                continue;
            }
            roomNames.push(name);
            for (const m of (r.common && r.common.members) || []) {
                roomOf[m] = name;
            }
        }
        const adapters = new Set();
        const list = [];
        for (const o of Object.values(states || {})) {
            if (!o || !o._id || o._id.startsWith('system.')) {
                continue;
            }
            const id = o._id,
                cm = o.common || {};
            const parts = id.split('.');
            adapters.add(parts.slice(0, 2).join('.'));
            // Kanal/Gerät darüber und Raum: nächster Vorfahre, der einen hat
            let chan = '',
                room = roomOf[id] || '';
            for (let i = parts.length - 1; i > 1 && (!chan || !room); i--) {
                const pid = parts.slice(0, i).join('.');
                if (!chan && parents[pid]) {
                    chan = parents[pid];
                }
                if (!room && roomOf[pid]) {
                    room = roomOf[pid];
                }
            }
            const nm = String(text(cm.name) || parts[parts.length - 1]);
            list.push({
                id,
                name: chan && chan !== nm ? `${chan} · ${nm}` : nm,
                chan,
                room,
                type: cm.type || 'mixed',
                role: cm.role || '',
                unit: cm.unit || undefined,
                min: typeof cm.min === 'number' ? cm.min : undefined,
                max: typeof cm.max === 'number' ? cm.max : undefined,
                write: cm.write !== false,
                hay: `${id} ${nm} ${chan} ${room}`.toLowerCase(),
            });
        }
        list.sort((a, b) => a.id.localeCompare(b.id));
        this.idx = { t: Date.now(), list, rooms: roomNames.sort(), adapters: [...adapters].sort() };
        return this.idx;
    }

    /**
     * Suche aus dem Designer (über das Panel weitergereicht); Antwort höchstens ~12 kB
     *
     * @param {any} c Kontext
     * @param {any} m objq-Nachricht
     */
    async objQuery(c, m) {
        const idx = await this.objIndex();
        const words = String(m.q || '')
            .toLowerCase()
            .split(/\s+/)
            .filter(Boolean);
        const hits = idx.list.filter(
            d =>
                words.every(w => d.hay.includes(w)) &&
                (!m.room || d.room === m.room) &&
                (!m.adapter || d.id.startsWith(`${m.adapter}.`)) &&
                (!m.type || d.type === m.type || d.type === 'mixed') &&
                (!m.write || d.write),
        );
        const list = [];
        // Statusdisplay hat wenig RAM und schickt "max" mit
        const limit = Math.max(2000, Math.min(11000, Number(m.max) || 11000));
        let size = 400,
            more = false;
        for (const d of hits) {
            if (list.length >= 60 || size > limit) {
                more = true;
                break;
            }
            const { hay, ...item } = d;
            const s = await this.getForeignStateAsync(d.id).catch(() => null);
            item.val = s ? s.val : null;
            if (typeof item.val === 'string' && item.val.length > 60) {
                item.val = `${item.val.slice(0, 60)}…`;
            }
            size += JSON.stringify(item).length + 1;
            list.push(item);
        }
        // "t" und "to" zuerst: das Panel reicht die Antwort anhand dieses Anfangs ungeparst weiter
        c.panel.send({ t: 'objr', to: m.to, req: m.req, list, rooms: idx.rooms, adapters: idx.adapters, more });
    }

    /**
     * Zustand vom Panel (Firmware ab 0.6.1)
     *
     * @param {any} c Kontext
     * @param {any} s st-Nachricht
     */
    async applyStatus(c, s) {
        if (!c.serial) {
            return;
        }
        const pre = c.serial;
        if (typeof s.page === 'number') {
            await this.setPage(c, s.page);
        }
        if (typeof s.sleep === 'number') {
            await this.setStateChangedAsync(`${pre}.control.sleep`, s.sleep, true);
            await this.setStateChangedAsync(`${pre}.control.screen`, s.sleep < 2, true);
        }
        if (typeof s.brightness === 'number') {
            await this.setStateChangedAsync(`${pre}.control.brightness`, s.brightness, true);
        }
        if (typeof s.backlight === 'number') {
            await this.setStateChangedAsync(`${pre}.control.backlight`, s.backlight, true);
        }
        if (typeof s.sd === 'boolean') {
            await this.setStateChangedAsync(`${pre}.info.sd`, s.sd, true);
        }
        if (typeof s.update === 'string') {
            await this.setStateChangedAsync(`${pre}.info.updateAvailable`, !!s.update, true);
            if (s.update) {
                await this.setStateChangedAsync(`${pre}.info.latestVersion`, s.update, true);
            }
        }
        if (Array.isArray(s.relays)) {
            await this.applyRelays(c, s.relays);
        }
    }

    /**
     * @param {any} c Kontext
     * @param {boolean[]} relays Relaiszustände
     */
    async applyRelays(c, relays) {
        const pre = c.serial;
        if (c.relays !== relays.length) {
            await this.extendObjectAsync(`${pre}.relays`, { type: 'channel', common: { name: 'Relais' }, native: {} });
            for (let i = 1; i <= relays.length; i++) {
                await this.extendObjectAsync(
                    `${pre}.relays.${i}`,
                    st('boolean', 'switch', `Relais ${i}`, { write: true }),
                );
            }
            c.relays = relays.length;
        }
        for (let i = 0; i < relays.length; i++) {
            await this.setStateChangedAsync(`${pre}.relays.${i + 1}`, !!relays[i], true);
        }
    }

    /**
     * Systemwerte per REST (alle <interval> s, solange verbunden)
     *
     * @param {any} c Kontext
     */
    poll(c) {
        if (c.pollTimer) {
            clearTimeout(c.pollTimer);
        }
        const run = async () => {
            c.pollTimer = null;
            if (!c.panel.connected || !c.serial) {
                return;
            }
            try {
                const s = await c.panel.rest('/api/status');
                const pre = c.serial;
                const set = (id, v) =>
                    v === undefined || v === null ? undefined : this.setStateChangedAsync(`${pre}.${id}`, v, true);
                await set('info.rssi', s.rssi);
                await set('info.uptime', s.uptime);
                await set('info.temperature', typeof s.temp === 'number' ? Math.round(s.temp * 10) / 10 : undefined);
                await set('info.heapFree', typeof s.heapFree === 'number' ? Math.round(s.heapFree / 1024) : undefined);
                await set(
                    'info.psramFree',
                    typeof s.psramFree === 'number' ? Math.round(s.psramFree / 1024) : undefined,
                );
                await set('info.ip', s.ip);
                await set('info.version', s.version);
                if (s.sd) {
                    await set('info.sd', !!s.sd.mounted);
                    await set('info.sdFree', s.sd.mounted ? Math.round((s.sd.total - s.sd.used) / 1048576) : 0);
                }
                // weiß der Adapter selbst Bescheid (Release auf GitHub), gilt seine Auskunft
                if (!(this.store && (await this.store.writeFirmwareState(c))) && s.ota) {
                    await set('info.updateAvailable', !!s.ota.available);
                    if (s.ota.latest) {
                        await set('info.latestVersion', s.ota.latest);
                    }
                }
                // ältere Firmware ohne "st": Zustand aus dem Status übernehmen
                await this.applyStatus(c, {
                    sleep: s.sleep,
                    backlight: s.brightness,
                    relays: s.relays,
                });
            } catch (e) {
                this.log.debug(`${c.row.host}: Status nicht lesbar – ${e.message}`);
            }
            if (c.panel.connected) {
                c.pollTimer = setTimeout(run, Math.max(10, Number(this.config.interval) || 60) * 1000);
            }
        };
        c.pollTimer = setTimeout(run, 500);
    }

    async updateConnection() {
        const all =
            this.ctx.length > 0 && this.ctx.every(c => (c.type === 'statusdisplay' ? c.online : c.panel.connected));
        await this.setStateChangedAsync('info.connection', all, true);
    }

    /**
     * Benötigte IDs eines Panels abonnieren und die aktuellen Werte schicken
     *
     * @param {any} c Kontext
     * @param {string[]} ids IDs aus dem Layout
     */
    async updateIds(c, ids) {
        const next = new Set(ids.filter(id => typeof id === 'string' && id && !id.startsWith('relay:')));
        for (const id of c.ids) {
            if (!next.has(id)) {
                const set = this.subs.get(id);
                if (set) {
                    set.delete(c);
                    if (!set.size) {
                        this.subs.delete(id);
                        if (!this.store || !this.store.needs(id)) {
                            await this.unsubscribeForeignStatesAsync(id);
                        }
                    }
                }
            }
        }
        for (const id of next) {
            let set = this.subs.get(id);
            if (!set) {
                set = new Set();
                this.subs.set(id, set);
                await this.subscribeForeignStatesAsync(id);
            }
            set.add(c);
        }
        c.ids = next;
        if (c.serial) {
            await this.setStateChangedAsync(`${c.serial}.info.datapoints`, next.size, true);
        }
        // aktuelle Werte in einem Rutsch
        /** @type {Record<string,string>} */
        const vals = {};
        const missing = [];
        for (const id of next) {
            const s = await this.getForeignStateAsync(id);
            if (s) {
                vals[id] = toPanel(s.val);
            } else if (!(await this.getObjectCommon(id))) {
                missing.push(id);
            }
        }
        if (missing.length) {
            this.log.warn(`${c.row.name || c.row.host}: Datenpunkte nicht gefunden: ${missing.join(', ')}`);
        }
        c.panel.sendVals(vals);
    }

    /**
     * common eines Objekts (5 min zwischengespeichert)
     *
     * @param {string} id ID
     * @returns {Promise<any>} common oder null
     */
    async getObjectCommon(id) {
        const hit = this.objCache.get(id);
        if (hit && Date.now() - hit.t < 300000) {
            return hit.common;
        }
        const o = await this.getForeignObjectAsync(id).catch(() => null);
        const common = o && o.type === 'state' ? o.common : null;
        this.objCache.set(id, { common, t: Date.now() });
        return common;
    }

    /**
     * Bedienung am Panel -> Datenpunkt setzen
     *
     * @param {any} c Kontext
     * @param {string} id ID
     * @param {string} text Wert vom Panel
     */
    async panelSet(c, id, text) {
        if (!id) {
            return;
        }
        const common = await this.getObjectCommon(id);
        if (!common) {
            throw new Error('Datenpunkt existiert nicht');
        }
        if (common.write === false) {
            throw new Error('Datenpunkt ist schreibgeschützt (common.write = false)');
        }
        const r = fromPanel(text, common);
        if (!r.ok) {
            throw new Error(r.error);
        }
        this.log.debug(`${c.row.name || c.row.host}: ${id} = ${JSON.stringify(r.val)}`);
        await this.setForeignStateAsync(id, r.val, false);
    }

    /**
     * @param {string} id ID
     * @param {ioBroker.State | null | undefined} state Zustand
     */
    onStateChange(id, state) {
        if (!state) {
            return;
        }
        if (id.startsWith(`${this.namespace}.matrix.`)) {
            if (!state.ack) {
                this.matrixCommand(id.slice(this.namespace.length + 8), state).catch(e =>
                    this.log.warn(`${id}: ${e.message}`),
                );
            }
            return;
        }
        const sm =
            !state.ack && id.startsWith(`${this.namespace}.`)
                ? /^([^.]+)\.schedules\.(?:([^.]+)\.)?enabled$/.exec(id.slice(this.namespace.length + 1))
                : null;
        if (sm) {
            this.schedEnable(sm[1], sm[2], state).catch(e => this.log.warn(`${id}: ${e.message}`));
            return;
        }
        if (id.startsWith(`${this.namespace}.`) && !state.ack) {
            const rel = id.slice(this.namespace.length + 1);
            this.command(rel, state).catch(e => {
                this.log.warn(`${id}: ${e.message}`);
                const c = this.ctx.find(x => x.serial && rel.startsWith(`${x.serial}.`));
                if (c) {
                    this.setLastError(c, `${rel.slice(c.serial.length + 1)}: ${e.message}`);
                }
            });
        }
        if (this.store) {
            this.store.onState(id, state);
        }
        const set = this.subs.get(id);
        if (!set) {
            return;
        }
        if (this.config.onlyAck && !state.ack) {
            return;
        }
        const v = toPanel(state.val);
        for (const c of set) {
            c.panel.sendVal(id, v);
        }
    }

    /**
     * Befehl über einen eigenen Datenpunkt
     *
     * @param {string} rel ID ohne Namensraum, z.B. a1b2c3.control.page
     * @param {ioBroker.State} state Zustand
     */
    async command(rel, state) {
        const dot = rel.indexOf('.');
        const serial = rel.slice(0, dot),
            key = rel.slice(dot + 1);
        const c = this.ctx.find(x => x.serial === serial);
        if (!c) {
            return;
        }
        if (c.type === 'statusdisplay') {
            await this.sdCommand(c, rel, key, state);
            return;
        }
        const p = c.panel;
        const need = () => {
            if (!p.connected) {
                throw new Error('Panel nicht verbunden');
            }
        };
        const v = state.val;
        switch (key) {
            case 'control.page':
                need();
                p.send({ t: 'page', page: Math.max(0, Math.round(Number(v) || 0)) });
                break;
            case 'control.wake':
                need();
                p.send({ t: 'wake' });
                await this.setStateAsync(rel, false, true);
                break;
            case 'control.screen':
                need();
                p.send(v ? { t: 'wake' } : { t: 'screen', on: false });
                break;
            case 'control.toast':
                need();
                if (String(v || '').trim()) {
                    p.send({
                        t: 'toast',
                        text: String(v),
                        ms: Math.max(1000, (Number(this.config.toastSeconds) || 5) * 1000),
                    });
                }
                await this.setStateAsync(rel, String(v || ''), true);
                break;
            case 'control.brightness': {
                const b = Math.max(5, Math.min(100, Math.round(Number(v) || 0)));
                await p.rest('/api/display', { brightness: b });
                await this.setStateAsync(rel, b, true);
                break;
            }
            case 'control.restart':
                await p.rest('/api/restart', {});
                this.log.info(`${c.row.name || c.row.host}: Neustart ausgelöst`);
                break;
            case 'control.backup':
                need();
                if (this.store) {
                    await this.store.backup(c, true);
                }
                await this.setStateAsync(rel, false, true);
                break;
            case 'control.updateCheck':
                if (this.store && this.store.fw) {
                    await this.store.checkFirmware(true);
                    break;
                }
                await p.rest('/api/update/github', { action: 'check' });
                setTimeout(() => this.poll(c), 8000);
                break;
            case 'control.updateInstall':
                if (this.store && this.store.fw && this.store.fw.newer(c.board, c.version)) {
                    await this.store.install(c);
                    break;
                }
                await p.rest('/api/update/github', { action: 'install' });
                this.log.info(`${c.row.name || c.row.host}: Firmware-Update gestartet`);
                break;
            default: {
                const m = /^relays\.(\d)$/.exec(key);
                if (m) {
                    await p.rest('/api/relay', { relay: Number(m[1]), on: !!v });
                    await this.setStateAsync(rel, !!v, true);
                }
            }
        }
    }

    /**
     * Befehl an ein Statusdisplay; bestätigt wird erst, wenn das Display ihn angenommen hat
     *
     * @param {any} c Kontext
     * @param {string} rel ID ohne Namensraum
     * @param {string} key ID relativ zum Gerät
     * @param {ioBroker.State} state Zustand
     */
    async sdCommand(c, rel, key, state) {
        if (key === 'control.refresh') {
            await this.sdPoll(c);
            await this.setStateAsync(rel, true, true);
            return;
        }
        try {
            const ackVal = await c.sd.command(key, state.val);
            if (ackVal !== undefined) {
                await this.setStateAsync(rel, { val: ackVal, ack: true });
            }
        } catch (e) {
            this.log.warn(`${c.label()}: ${key} = ${JSON.stringify(state.val)}: ${e.message}`);
            this.setLastError(c, `${key}: ${e.message}`);
        }
        // Anzeige gleich wieder abholen, damit die Datenpunkte stimmen
        this.sdPollSoon(c, 300);
    }

    // ---------------- Matrix-Regen ----------------

    async matrixSetup() {
        for (const [id, obj] of Object.entries(MATRIX_OBJECTS)) {
            await this.extendObjectAsync(id, /** @type {any} */ (obj));
        }
        for (const [id, obj] of Object.entries(MATRIX_OBJECTS)) {
            const def = /** @type {any} */ (obj).common.def;
            if (def !== undefined && !(await this.getStateAsync(id))) {
                await this.setStateAsync(id, def, true);
            }
        }
        await this.setStateAsync('matrix.active', false, true);
        await this.setStateAsync('matrix.devices', '[]', true);
        await this.subscribeStatesAsync('matrix.*');
        const cfg = /** @type {any} */ (this.config);
        if (cfg.mxEnabled === false) {
            this.log.info('Matrix-Regen ist in den Einstellungen abgeschaltet');
            return;
        }
        const mx = new MatrixSync({
            port: Number(cfg.mxPort) || 7701,
            address: cfg.mxAddress || '',
            broadcast: !!cfg.mxBroadcast,
            net: cfg.mxNet || '',
            src: `iobroker.${this.namespace}`,
            ver: this.version || '',
        });
        mx.on('warn', m => this.log.warn(`Matrix-Regen: ${m}`));
        mx.on('error', e => this.log.warn(`Matrix-Regen: ${e.message}`));
        mx.on('start', o => {
            this.log.info(`Matrix-Regen gestartet von ${o.src || '?'}`);
            this.matrixRunning(String(o.id), Number(o.dur) || 0, String(o.src || '')).catch(() => {});
        });
        mx.on('stop', o => {
            if (o.id === '*' || o.id === this.mxRun.id) {
                this.matrixStopped().catch(() => {});
            }
        });
        mx.on('peers', list => {
            this.setStateAsync('matrix.devices', JSON.stringify(list), true).catch(() => {});
        });
        await mx.start();
        this.mx = mx;
        this.log.info(
            `Matrix-Regen bereit: UDP ${mx.port}, ${cfg.mxAddress ? `an ${cfg.mxAddress}` : mx.broadcast ? 'Broadcast' : 'Multicast'}${mx.net ? `, Netz „${mx.net}“` : ''}`,
        );
    }

    /**
     * Durchlauf läuft (selbst gestartet oder von einem Gerät)
     *
     * @param {string} id Kennung
     * @param {number} dur Dauer in s (0 = bis Stopp)
     * @param {string} src Absender
     */
    async matrixRunning(id, dur, src) {
        if (this.mxRun.timer) {
            clearTimeout(this.mxRun.timer);
        }
        this.mxRun = { id, timer: null };
        if (dur > 0) {
            // nach Ablauf (plus Zeit, bis die letzten Tropfen unten sind) gilt der Regen als beendet
            this.mxRun.timer = setTimeout(
                () => {
                    if (this.mxRun.id === id) {
                        this.matrixStopped().catch(() => {});
                    }
                },
                dur * 1000 + 3000,
            );
        }
        await this.setStateAsync('matrix.source', src, true);
        await this.setStateAsync('matrix.active', true, true);
    }

    async matrixStopped() {
        if (this.mxRun.timer) {
            clearTimeout(this.mxRun.timer);
        }
        this.mxRun = { id: '', timer: null };
        await this.setStateAsync('matrix.active', false, true);
    }

    /**
     * Befehl im Kanal matrix
     *
     * @param {string} key z. B. active
     * @param {ioBroker.State} state Zustand
     */
    async matrixCommand(key, state) {
        if (key === 'active') {
            if (!this.mx) {
                throw new Error('Matrix-Regen ist abgeschaltet oder UDP nicht verfügbar');
            }
            if (state.val) {
                const g = async (k, d) => {
                    const s = await this.getStateAsync(`matrix.${k}`);
                    return s && s.val !== null && s.val !== undefined ? s.val : d;
                };
                const o = this.mx.sendStart(
                    cleanParams({
                        dur: await g('duration', 60),
                        spd: await g('speed', 100),
                        dens: await g('density', 60),
                        col: await g('color', '#00ff41'),
                        txt: await g('text', ''),
                        grp: await g('group', '*'),
                    }),
                );
                this.log.info(`Matrix-Regen gestartet (${o.dur ? `${o.dur} s` : 'bis Stopp'})`);
                await this.matrixRunning(o.id, o.dur, 'ioBroker');
            } else {
                this.mx.sendStop(this.mxRun.id || '*', 1000);
                await this.matrixStopped();
            }
            return;
        }
        if (!['duration', 'speed', 'density', 'color', 'text', 'group'].includes(key)) {
            return;
        }
        const map = { duration: 'dur', speed: 'spd', density: 'dens', color: 'col', text: 'txt', group: 'grp' };
        const p = cleanParams({ [map[key]]: state.val });
        await this.setStateAsync(`matrix.${key}`, p[map[key]], true);
    }

    /**
     * Nachrichten aus der Admin-Oberfläche
     *
     * @param {ioBroker.Message} obj Nachricht
     */
    async onMessage(obj) {
        if (!obj || !obj.command) {
            return;
        }
        const reply = r => obj.callback && this.sendTo(obj.from, obj.command, r, obj.callback);
        try {
            const own = this.store ? this.store.message(obj.command, obj.message) : undefined;
            if (own !== undefined) {
                reply(await own);
                return;
            }
            if (obj.command === 'schedHtml') {
                reply(await this.schedHtmlText());
                return;
            }
            if (obj.command === 'schedList' || obj.command === 'schedAction') {
                reply(await this.schedAdmin(obj.command, /** @type {any} */ (obj.message) || {}));
                return;
            }
            if (obj.command === 'discover') {
                const list = await discover(3000);
                reply(
                    list.map(p => ({
                        value: p.ip || `${p.host}.local`,
                        label: `${TYPES[p.device] || p.device} ${p.name} – ${p.ip || p.host}${p.version ? ` (Firmware ${p.version})` : ''}`,
                    })),
                );
            } else if (obj.command === 'discoverAdd') {
                // gefundene Geräte an die Tabelle anhängen (useNative in jsonConfig)
                const m = /** @type {any} */ (obj.message) || {};
                const rows = Array.isArray(m.panels) ? m.panels : [];
                const known = new Set(
                    rows.map(r =>
                        String(r.host || '')
                            .toLowerCase()
                            .replace(/\.local$/, ''),
                    ),
                );
                const list = await discover(3000);
                const added = [];
                for (const p of list) {
                    if (known.has(p.ip) || known.has(p.host)) {
                        continue;
                    }
                    rows.push({
                        enabled: true,
                        type: p.device,
                        name: p.device === 'wandpanel' ? p.name || '' : '',
                        host: p.ip || `${p.host}.local`,
                        apiKey: '',
                        user: '',
                        password: '',
                    });
                    added.push(`${TYPES[p.device]} ${p.name} (${p.ip || p.host})`);
                }
                const text = !list.length
                    ? 'Kein Gerät gefunden. mDNS funktioniert nicht in jedem Netz (z. B. Docker ohne Host-Netz) – dann die IP-Adresse eintragen.'
                    : added.length
                      ? `Hinzugefügt: ${added.join(', ')} – jetzt speichern.`
                      : `${list.length} Gerät(e) gefunden, alle schon eingetragen.`;
                reply(added.length ? { native: { panels: rows }, result: text } : { result: text });
            } else if (obj.command === 'test') {
                const m = /** @type {any} */ (obj.message) || {};
                const host = String(m.host || '').trim();
                if (!host) {
                    reply({ error: 'Adresse fehlt' });
                    return;
                }
                const p = new Panel({
                    host,
                    apiKey: m.apiKey || this.config.apiKey || '',
                    user: m.user || '',
                    pass: m.password || '',
                    timeout: 5,
                    resolve: this.resolver,
                });
                const s = await p.rest('/api/status');
                if (s && s.device === 'statusdisplay') {
                    reply({
                        result: `Verbindung OK: ${s.host} (Statusdisplay, Firmware ${s.version}, ${s.ip}, ${s.role})${
                            /^3\.(3[5-9]|[4-9]\d)|^[4-9]\./.test(String(s.version))
                                ? ''
                                : ' – für Datenpunkte am Display ist Firmware 3.35 nötig'
                        }`,
                    });
                } else {
                    reply({ result: `Verbindung OK: ${s.name} (Wandpanel, Firmware ${s.version}, ${s.ip})` });
                }
            } else if (obj.command === 'importStatusdisplay') {
                const m = /** @type {any} */ (obj.message) || {};
                reply(await this.importStatusdisplay(Array.isArray(m.panels) ? m.panels : []));
            } else {
                reply({ error: 'unbekannter Befehl' });
            }
        } catch (e) {
            reply({ error: e.message });
        }
    }

    /**
     * Einstellungen des alten Adapters statusdisplay übernehmen: Display als Zeile in die Tabelle,
     * die Tabelle "Werte senden" als Datenpunkte direkt in die Dienste des Displays (Firmware ab 3.35).
     *
     * @param {any[]} rows aktuelle Tabelle aus der Admin-Oberfläche
     * @returns {Promise<any>} Antwort für sendTo (native + result)
     */
    async importStatusdisplay(rows) {
        const insts = await this.getForeignObjectsAsync('system.adapter.statusdisplay.*', 'instance');
        const list = Object.values(insts || {}).filter(o => o && o.native);
        if (!list.length) {
            return { error: 'Keine Instanz des Adapters statusdisplay gefunden.' };
        }
        const notes = [];
        let added = 0;
        for (const inst of list) {
            const n = /** @type {any} */ (inst.native);
            const name = inst._id.replace('system.adapter.', '');
            const host = String(n.host || '').trim();
            if (!host) {
                notes.push(`${name}: keine Adresse eingetragen`);
                continue;
            }
            // Schlüssel/Passwort: der alte Adapter gibt sie nicht heraus (protectedNative) – dann aus der Zeile hier
            const dec = v => {
                try {
                    return v ? this.decrypt(String(v)) : '';
                } catch {
                    return '';
                }
            };
            const h = host.toLowerCase().replace(/\.local$/, '');
            let row = rows.find(
                r =>
                    String(r.host || '')
                        .toLowerCase()
                        .replace(/\.local$/, '') === h,
            );
            if (!row) {
                row = {
                    enabled: true,
                    type: 'statusdisplay',
                    name: '',
                    host,
                    apiKey: dec(n.apiKey),
                    user: String(n.user || ''),
                    password: dec(n.password),
                };
                rows.push(row);
                added++;
            }
            const apiKey = row.apiKey || this.config.apiKey || '';
            const user = row.user || '';
            const password = row.password || '';
            // Werte senden -> Dienste am Display
            const map = (Array.isArray(n.services) ? n.services : []).filter(
                r => r && r.enabled !== false && r.state && r.service,
            );
            if (!map.length) {
                notes.push(`${name}: ${host} übernommen`);
                continue;
            }
            const p = new Panel({ host, apiKey, user, pass: password, timeout: 5, resolve: this.resolver });
            try {
                const s = await p.rest('/api/status');
                if (!s || s.device !== 'statusdisplay') {
                    throw new Error('Antwort ist nicht von einem Statusdisplay');
                }
                if (!/^3\.(3[5-9]|[4-9]\d)|^[4-9]\./.test(String(s.version))) {
                    throw new Error(
                        `Firmware ${s.version} – Datenpunkte an Diensten gehen erst ab 3.35, bitte erst updaten`,
                    );
                }
                const cfg = await p.rest('/api/services');
                const svc = Array.isArray(cfg.services) ? cfg.services : [];
                const done = [],
                    missing = [];
                for (const r of map) {
                    const sv = svc.find(x => x.key === r.service);
                    if (!sv) {
                        missing.push(r.service);
                        continue;
                    }
                    sv.iob = String(r.state).trim();
                    sv.iob_mode = OLD_MODES.includes(r.mode) ? r.mode : 'auto';
                    delete sv.src;
                    done.push(`${r.service} ← ${sv.iob}`);
                }
                if (done.length) {
                    await p.rest('/api/services', {
                        services: svc,
                        pages: cfg.pages,
                        page_sec: cfg.page_sec,
                        page_titles: cfg.page_titles,
                        separator: cfg.separator,
                        align: cfg.align,
                    });
                }
                notes.push(
                    `${name}: ${done.length} Zuordnung(en) ins Display geschrieben${missing.length ? `, Dienst(e) fehlen am Display: ${missing.join(', ')}` : ''}`,
                );
            } catch (e) {
                const auth = /Anmeldung/.test(e.message)
                    ? ' – API-Schlüssel oder Benutzer/Passwort in der Zeile eintragen, speichern und nochmal übernehmen'
                    : '';
                notes.push(`${name}: ${host} übernommen, „Werte senden“ nicht: ${e.message}${auth}`);
            }
        }
        const text = `${notes.join(' · ')}${added ? ' – jetzt speichern.' : ''}`;
        return added ? { native: { panels: rows }, result: text } : { result: text };
    }

    /** @param {() => void} callback fertig */
    onUnload(callback) {
        this.stopped = true;
        try {
            if (this.mxRun.timer) {
                clearTimeout(this.mxRun.timer);
            }
            if (this.mx) {
                this.mx.stop();
            }
            for (const c of this.ctx) {
                if (c.pollTimer) {
                    clearTimeout(c.pollTimer);
                }
                if (c.palmTimer) {
                    clearTimeout(c.palmTimer);
                }
                c.panel.stop();
            }
            if (this.store) {
                this.store.stop();
            }
            if (this.sched) {
                this.sched.stop();
            }
            callback();
        } catch {
            callback();
        }
    }
}

if (require.main !== module) {
    /** @param {Partial<utils.AdapterOptions>} [options] Optionen */
    module.exports = options => new Esp324848s040(options);
} else {
    new Esp324848s040();
}
