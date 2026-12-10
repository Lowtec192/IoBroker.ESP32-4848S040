'use strict';

/*
 * ioBroker-Adapter für das Wandpanel (GUITION ESP32-4848S040, Firmware Lowtec192/ESP32-4848S040).
 *
 * Je Panel eine WebSocket-Verbindung (Port 81):
 *   - das Panel meldet, welche ioBroker-IDs seine Kacheln brauchen ("info"/"ids");
 *     der Adapter abonniert genau diese Datenpunkte und schickt jede Änderung ans Panel
 *   - Bedienungen am Panel ("set") setzt der Adapter als Befehl (ack=false), passend zu common.type
 *   - Zustand (Seite, Bildschirm, Helligkeit, Relais, Update) kommt sofort per "st"
 * Zusätzlich alle <interval> s GET /api/status für Systemwerte (WLAN, Temperatur, Speicher, SD-Karte).
 */

const utils = require('@iobroker/adapter-core');
const { Panel } = require('./lib/panel');
const { discover, makeResolver } = require('./lib/mdns');
const { toPanel, fromPanel, safeId } = require('./lib/convert');

const SLEEP = { 0: 'an', 1: 'gedimmt', 2: 'aus' };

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

/** Datenpunkte je Panel (relativ zu <instanz>.<seriennummer>) */
const PANEL_OBJECTS = {
    info: { type: 'channel', common: { name: 'Information' }, native: {} },
    'info.connected': st('boolean', 'indicator.reachable', 'Verbunden', { def: false }),
    'info.name': st('string', 'info.name', 'Name des Panels'),
    'info.host': st('string', 'info.address', 'Eingetragene Adresse'),
    'info.ip': st('string', 'info.ip', 'IP-Adresse'),
    'info.serial': st('string', 'info.serial', 'Seriennummer'),
    'info.version': st('string', 'info.firmware', 'Firmware-Version'),
    'info.rssi': st('number', 'value.rssi', 'WLAN-Signal', { unit: 'dBm' }),
    'info.uptime': st('number', 'value.interval', 'Laufzeit seit Start', { unit: 's' }),
    'info.temperature': st('number', 'value.temperature', 'Chip-Temperatur', { unit: '°C' }),
    'info.heapFree': st('number', 'value', 'Freier interner Speicher', { unit: 'kB' }),
    'info.psramFree': st('number', 'value', 'Freier PSRAM', { unit: 'kB' }),
    'info.sd': st('boolean', 'indicator', 'SD-Karte eingebunden'),
    'info.sdFree': st('number', 'value', 'Freier Platz auf der SD-Karte', { unit: 'MB' }),
    'info.updateAvailable': st('boolean', 'indicator.maintenance', 'Neue Firmware auf GitHub'),
    'info.latestVersion': st('string', 'text', 'Neueste Firmware auf GitHub'),
    'info.datapoints': st('number', 'value', 'Abonnierte Datenpunkte'),
    control: { type: 'channel', common: { name: 'Steuerung' }, native: {} },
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
    'control.toast': st('string', 'text', 'Meldung auf dem Panel anzeigen', { write: true, def: '' }),
    'control.restart': button('Panel neu starten'),
    'control.updateCheck': button('Auf neue Firmware prüfen'),
    'control.updateInstall': button('Neue Firmware aus GitHub installieren'),
};

class Esp324848s040 extends utils.Adapter {
    /** @param {Partial<utils.AdapterOptions>} [options] Optionen */
    constructor(options = {}) {
        super({ ...options, name: 'esp32-4848s040' });
        /** @type {Array<{row: any, panel: Panel, serial: string, objectsDone: boolean, ids: Set<string>, titles: string[], relays: number, pollTimer: NodeJS.Timeout|null, lastErr: string}>} */
        this.ctx = [];
        /** @type {Map<string, Set<any>>} ioBroker-ID -> Panels, die sie brauchen */
        this.subs = new Map();
        /** @type {Map<string, {common: any, t: number}>} */
        this.objCache = new Map();
        this.resolver = makeResolver();
        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('message', this.onMessage.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    async onReady() {
        await this.setStateAsync('info.connection', false, true);
        const cfg = this.config;
        /** @type {any[]} */
        const all = Array.isArray(cfg.panels) ? cfg.panels : [];
        const rows = all.filter(r => r && r.enabled !== false && String(r.host || '').trim());
        if (!rows.length) {
            this.log.warn(
                'Noch kein Panel eingetragen – in den Einstellungen der Instanz die Adresse eintragen oder suchen lassen.',
            );
            return;
        }
        await this.subscribeStatesAsync('*');
        for (const row of rows) {
            const panel = new Panel({
                host: row.host,
                apiKey: row.apiKey || cfg.apiKey || '',
                timeout: Number(cfg.timeout) || 5,
                resolve: this.resolver,
                wsPort: Number(row.wsPort) || 81, // nur für Tests, nicht in der Oberfläche
            });
            const c = {
                row,
                panel,
                serial: '',
                objectsDone: false,
                ids: new Set(),
                titles: [],
                relays: 0,
                pollTimer: null,
                lastErr: '',
            };
            this.ctx.push(c);
            this.wire(c);
            panel.start();
        }
    }

    /**
     * Ereignisse eines Panels verdrahten
     *
     * @param {any} c Kontext
     */
    wire(c) {
        const p = c.panel;
        const label = () => c.row.name || (p.info && p.info.name) || c.row.host;
        p.on('info', async m => {
            try {
                const serial = safeId(m.serial || c.row.host);
                if (this.ctx.some(o => o !== c && o.serial === serial)) {
                    this.log.warn(`${c.row.host}: Panel ${serial} ist mehrfach eingetragen – nur einmal eintragen`);
                }
                c.lastErr = '';
                if (c.serial !== serial) {
                    c.objectsDone = false;
                }
                await this.ensureObjects(c, m, serial);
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
                await this.setTitles(c, m.titles);
                await this.setPage(c, Number(m.page) || 0);
                await this.updateIds(c, m.ids || []);
                await this.updateConnection();
                this.poll(c);
            } catch (e) {
                this.log.error(`${label()}: ${e.message}`);
            }
        });
        p.on('ids', async m => {
            await this.setTitles(c, m.titles);
            await this.updateIds(c, m.ids || []);
            this.log.debug(`${label()}: Layout geändert, ${(m.ids || []).length} Datenpunkte`);
        });
        p.on('set', (id, val) =>
            this.panelSet(c, id, val).catch(e => this.log.warn(`${label()}: ${id} – ${e.message}`)),
        );
        p.on('page', page => this.setPage(c, page).catch(() => undefined));
        p.on('status', s => this.applyStatus(c, s).catch(e => this.log.debug(`Zustand: ${e.message}`)));
        p.on('disconnected', async () => {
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
            // gleiche Meldung nicht bei jedem Neuversuch wiederholen
            if (msg !== c.lastErr) {
                c.lastErr = msg;
                this.log.warn(`${label()} (${c.row.host}): ${msg}`);
            }
        });
    }

    /**
     * Objekte eines Panels anlegen
     *
     * @param {any} c Kontext
     * @param {any} m info-Nachricht
     * @param {string} pre Seriennummer (Objekt-Präfix)
     */
    async ensureObjects(c, m, pre) {
        await this.extendObjectAsync(pre, {
            type: 'device',
            common: {
                name: c.row.name || m.name || `Wandpanel ${m.serial || ''}`,
                statusStates: { onlineId: `${this.namespace}.${pre}.info.connected` },
            },
            native: { host: c.row.host },
        });
        if (c.objectsDone) {
            return;
        }
        for (const [id, obj] of Object.entries(PANEL_OBJECTS)) {
            await this.extendObjectAsync(`${pre}.${id}`, /** @type {any} */ (obj));
        }
        c.objectsDone = true;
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
                if (s.ota) {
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
        const all = this.ctx.length > 0 && this.ctx.every(c => c.panel.connected);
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
                        await this.unsubscribeForeignStatesAsync(id);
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
        if (id.startsWith(`${this.namespace}.`) && !state.ack) {
            this.command(id.slice(this.namespace.length + 1), state).catch(e => this.log.warn(`${id}: ${e.message}`));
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
            case 'control.updateCheck':
                await p.rest('/api/update/github', { action: 'check' });
                setTimeout(() => this.poll(c), 8000);
                break;
            case 'control.updateInstall':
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
            if (obj.command === 'discover') {
                const list = await discover(3000);
                reply(
                    list.map(p => ({
                        value: p.ip || `${p.host}.local`,
                        label: `${p.name} – ${p.ip || p.host}${p.version ? ` (Firmware ${p.version})` : ''}`,
                    })),
                );
            } else if (obj.command === 'discoverAdd') {
                // gefundene Panels an die Tabelle anhängen (useNative in jsonConfig)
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
                    rows.push({ enabled: true, name: p.name || '', host: p.ip || `${p.host}.local`, apiKey: '' });
                    added.push(`${p.name} (${p.ip || p.host})`);
                }
                const text = !list.length
                    ? 'Kein Panel gefunden. mDNS funktioniert nicht in jedem Netz (z. B. Docker ohne Host-Netz) – dann die IP-Adresse eintragen.'
                    : added.length
                      ? `Hinzugefügt: ${added.join(', ')} – jetzt speichern.`
                      : `${list.length} Panel(s) gefunden, alle schon eingetragen.`;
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
                    timeout: 5,
                    resolve: this.resolver,
                });
                const s = await p.rest('/api/status');
                reply({ result: `Verbindung OK: ${s.name} (Firmware ${s.version}, ${s.ip})` });
            } else {
                reply({ error: 'unbekannter Befehl' });
            }
        } catch (e) {
            reply({ error: e.message });
        }
    }

    /** @param {() => void} callback fertig */
    onUnload(callback) {
        try {
            for (const c of this.ctx) {
                if (c.pollTimer) {
                    clearTimeout(c.pollTimer);
                }
                c.panel.stop();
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
