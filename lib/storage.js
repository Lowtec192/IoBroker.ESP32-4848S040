'use strict';

/**
 * Speicher des Adapters für die Wandpanels ("virtuelle SD-Karte"): verbindet Datenbank, Verläufe, Sicherung,
 * Diashow, Firmware und Ereignisprotokoll mit ioBroker und den Panels.
 *
 * Ab Panel-Firmware 0.19.0 (Feld "store" in der info-Nachricht). Nachrichten zusätzlich zu lib/panel.js:
 *   Adapter -> Panel
 *     {"t":"store","hist":bool,"bak":bool,"last":ms,"slides":n,"fw":{"version","size","notes"}|null}
 *     {"t":"hist","req","id","h","v":[..]}            Verlauf, letzter Punkt = jetzt, null = Lücke
 *     {"t":"slide","none":true} / {"t":"slide","error":".."}   sonst kommt das Bild per POST /api/slide
 *     {"t":"img","n","none"|"same"|"error"}     Bild-Kachel: leer, unverändert, Fehler; sonst POST /api/tileimg
 *     {"t":"img","id","new":true}                  Datenpunkt neu geschrieben, Adresse gleich: Bild evtl. neu
 *     {"t":"bakoffer","id","name","ts","same"}        Sicherung für ein frisches Panel
 *     {"t":"progress","text","pct"}                   Fortschrittsanzeige (pct -1 = schließen)
 *     {"t":"fwerr","msg"}                             Firmware kann nicht geliefert werden
 *     {"t":"iobr","to",..}                            Antwort für die Web-Oberfläche ("t" und "to" zuerst)
 *   Panel -> Adapter: histq, slideq, imgq, bak, bakrestore, ev, fwq, fwcheck, iobq
 *
 * Alle Verbindungen gehen vom Adapter zum Panel – am ioBroker-Rechner muss also kein Port offen sein.
 */

const path = require('node:path');
const utils = require('@iobroker/adapter-core');
const { Db } = require('./db');
const { History, toNum } = require('./history');
const { Backups } = require('./backup');
const { Firmware } = require('./firmware');
const { Slides } = require('./slides');
const { Pictures } = require('./pictures');

const DAY = 86400000;
const SLIDE_DIR = 'diashow';
/** Das Panel nimmt WebSocket-Nachrichten bis 15 kB an, eine größere würde die Verbindung trennen */
const MSG_MAX = 14000;
const BOARDS = { '4848s040': 'ESP32-4848S040', pandatouch: 'Panda Touch' };

const esc = s =>
    String(s === undefined || s === null ? '' : s).replace(
        /[&<>"']/g,
        ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch] || ch,
    );
const when = ts => new Date(ts).toLocaleString('de-DE', { dateStyle: 'medium', timeStyle: 'medium' });
const mb = n => (n < 1048576 ? `${Math.round(n / 1024)} kB` : `${(n / 1048576).toFixed(1).replace('.', ',')} MB`);

/**
 * IDs aller Diagramm-Linien eines Layouts
 *
 * @param {any} layout /api/layout
 * @returns {string[]} ioBroker-IDs
 */
function chartStates(layout) {
    const ids = new Set();
    const add = s => {
        if (typeof s === 'string' && s && !s.startsWith('relay:')) {
            ids.add(s);
        }
    };
    for (const p of (layout && layout.pages) || []) {
        for (const t of (p && p.tiles) || []) {
            if (t && t.type === 'chart') {
                add(t.state);
                for (const l of Array.isArray(t.lines) ? t.lines : []) {
                    add(l && l.state);
                }
            }
        }
    }
    return [...ids];
}

/** Speicher für alle Panels einer Instanz */
class Storage {
    /** @param {any} adapter Adapter-Instanz */
    constructor(adapter) {
        this.a = adapter;
        this.ns = adapter.namespace;
        this.pictures = new Pictures((ad, name) => adapter.readFileAsync(ad, name));
        /** @type {Db|null} */
        this.db = null;
        /** @type {History|null} */
        this.hist = null;
        /** @type {Backups|null} */
        this.bak = null;
        /** @type {Firmware|null} */
        this.fw = null;
        /** @type {Slides|null} */
        this.slides = null;
        /** @type {NodeJS.Timeout[]} */
        this.timers = [];
        /** @type {NodeJS.Timeout|null} */
        this.slideTimer = null;
        this.slideCount = -1;
        this.lastMaint = 0;
        this.flushErr = '';
    }

    /** Datenordner öffnen, Aufzeichnungen fortsetzen, Zeitgeber starten */
    async start() {
        const a = this.a,
            cfg = a.config;
        this.dir = utils.getAbsoluteInstanceDataDir(a);
        try {
            this.db = new Db(path.join(this.dir, 'wandpanel.db'));
        } catch (e) {
            const old = /sqlite/i.test(e.message) && Number(process.versions.node.split('.')[0]) < 23;
            a.log.warn(
                `Datenbank nicht verfügbar (${e.message})${old ? ` – nötig ist Node.js ab 22.13, hier läuft ${process.version}` : ''}. Verläufe, Sicherung und Protokoll sind aus, alles andere läuft.`,
            );
        }
        if (this.db) {
            this.bak = new Backups({
                db: this.db,
                dir: path.join(this.dir, 'sicherung'),
                encrypt: s => a.encrypt(s),
                decrypt: s => a.decrypt(s),
                keep: cfg.bakKeep,
            });
            if (cfg.histEnabled !== false) {
                this.hist = new History(this.db, { rawDays: cfg.histRawDays });
                await this.resumeHistory().catch(e => a.log.warn(`Verläufe: ${e.message}`));
                await a.subscribeForeignObjectsAsync('*');
            }
            this.every(30000, () => this.hist && this.hist.tick());
            this.every(60000, () => this.flush());
            this.every(3600000, () => this.maintain());
            this.timers.push(setTimeout(() => this.maintain(), 120000));
        }
        if (cfg.slidesEnabled !== false) {
            await a
                .setForeignObjectNotExistsAsync(this.ns, {
                    type: 'meta',
                    common: { name: 'Bilder für die Diashow der Wandpanels', type: 'meta.user' },
                    native: {},
                })
                .catch(e => a.log.debug(`Dateispeicher: ${e.message}`));
            this.slides = new Slides({
                cache: path.join(this.dir, 'diashow-cache'),
                dir: String(cfg.slidesDir || '').trim(),
                fit: cfg.slidesFit,
                list: () => this.listFiles(SLIDE_DIR, 0),
                read: async name => {
                    const r = await a.readFileAsync(this.ns, name);
                    return Buffer.isBuffer(r.file) ? r.file : Buffer.from(r.file);
                },
                warn: m => a.log.warn(m),
            });
            this.slideCount = await this.slides.scan(true).catch(() => 0);
            if (typeof a.subscribeForeignFiles === 'function') {
                await Promise.resolve(a.subscribeForeignFiles(this.ns, `${SLIDE_DIR}/*`)).catch(() => undefined);
                a.on('fileChange', () => this.slidesSoon(3000));
            }
            this.every(600000, () => this.slidesChanged());
        }
        if (cfg.fwEnabled !== false) {
            this.fw = new Firmware({ dir: path.join(this.dir, 'firmware'), api: cfg.fwApi || '' });
            this.timers.push(setTimeout(() => this.checkFirmware().catch(() => undefined), cfg.fwApi ? 1 : 20000));
            this.every(6 * 3600000, () => this.checkFirmware());
        }
    }

    /**
     * @param {number} ms Abstand
     * @param {() => any} fn Aufgabe; Fehler landen im Log
     */
    every(ms, fn) {
        this.timers.push(
            setInterval(async () => {
                try {
                    await fn();
                } catch (e) {
                    this.a.log.warn(`Speicher: ${e.message}`);
                }
            }, ms),
        );
    }

    /** Aufräumen beim Beenden (synchron, damit nichts verloren geht) */
    stop() {
        this.timers.forEach(t => clearTimeout(t));
        this.timers = [];
        if (this.slideTimer) {
            clearTimeout(this.slideTimer);
        }
        for (const c of this.a.ctx) {
            if (c.bakTimer) {
                clearTimeout(c.bakTimer);
            }
        }
        if (this.db) {
            try {
                if (this.hist) {
                    this.hist.finish();
                }
                this.db.checkpoint();
                this.db.close();
            } catch (e) {
                this.a.log.warn(`Datenbank beim Beenden: ${e.message}`);
            }
            this.db = this.hist = this.bak = null;
        }
    }

    /** Verläufe schreiben; die Datei ist danach für eine Kopie (ioBroker-Backup) vollständig */
    flush() {
        if (!this.db) {
            return;
        }
        try {
            if (this.hist) {
                this.hist.flush();
            }
            this.db.checkpoint();
            this.flushErr = '';
        } catch (e) {
            // gleiche Meldung (z. B. Platte voll) nicht jede Minute wiederholen
            if (this.flushErr !== e.message) {
                this.flushErr = e.message;
                this.a.log.error(`Datenbank: ${e.message}`);
            }
        }
    }

    /** Einmal täglich: verdichten, altes Protokoll löschen, Panels sichern */
    async maintain() {
        if (!this.db || Date.now() - this.lastMaint < DAY - 600000) {
            return;
        }
        this.lastMaint = Date.now();
        if (this.hist) {
            this.hist.compact();
        }
        const days = Math.max(1, Number(this.a.config.logDays) || 365);
        this.db.run('DELETE FROM events WHERE ts < ?', Date.now() - days * DAY);
        if (this.slides) {
            await this.slides.clean();
        }
        for (const c of this.a.ctx) {
            this.backupSoon(c, 5000);
        }
    }

    // ---------------- Panels ----------------

    /**
     * Panel-Ereignisse verdrahten
     *
     * @param {any} c Kontext
     */
    wire(c) {
        const p = c.panel,
            a = this.a;
        const safe = (what, fn) => m =>
            Promise.resolve()
                .then(() => fn(m))
                .catch(e => a.log.warn(`${c.label()}: ${what} – ${e.message}`));
        p.on(
            'histq',
            safe('Verlauf', m => {
                const v = this.hist ? this.hist.panelSeries(String(m.id), Number(m.h) || 24, Number(m.n) || 96) : null;
                p.send({
                    t: 'hist',
                    req: m.req,
                    id: m.id,
                    h: m.h,
                    v: (v || []).map(x => (x === null ? null : Number(x.toPrecision(7)))),
                });
            }),
        );
        p.on(
            'slideq',
            safe('Diashow', m => this.sendSlide(c, m)),
        );
        p.on(
            'imgq',
            safe('Bild-Kachel', m => this.sendPicture(c, m)),
        );
        p.on('bak', () => this.backupSoon(c, 3000));
        p.on(
            'bakrestore',
            safe('Sicherung', m => this.restore(c, m.id)),
        );
        p.on(
            'ev',
            safe('Ereignisse', m => this.addEvents(c, m.list)),
        );
        p.on(
            'fwq',
            safe('Firmware', () => this.install(c)),
        );
        p.on(
            'fwcheck',
            safe('Firmware', () => this.checkFirmware(true)),
        );
        p.on(
            'iobq',
            safe('Web-Oberfläche', m => this.uiQuery(c, m)),
        );
    }

    /**
     * Panel hat sich angemeldet
     *
     * @param {any} c Kontext
     * @param {any} m info-Nachricht
     */
    async connected(c, m) {
        c.board = m.board || '4848s040';
        c.version = String(m.version || '');
        c.store = Number(m.store) || 0;
        c.fresh = !!m.fresh;
        c.w = Number(m.w) || 480;
        c.h = Number(m.h) || 480;
        await this.syncCharts(c);
        if (!c.store) {
            if (!c.storeHint) {
                c.storeHint = true;
                this.a.log.info(
                    `${c.label()}: Sicherung, Diashow und Verläufe vom Adapter gehen ab Panel-Firmware 0.19.0 (installiert: ${c.version})`,
                );
            }
            return;
        }
        this.sendStore(c);
        await this.setLastBackup(c);
        if (c.fresh) {
            this.offerBackup(c);
        } else {
            this.backupSoon(c, 20000);
        }
    }

    /**
     * Dem Panel sagen, was der Adapter bietet
     *
     * @param {any} c Kontext
     */
    sendStore(c) {
        if (!c.store) {
            return;
        }
        const n = this.fw ? this.fw.newer(c.board, c.version) : null;
        const last = this.bak && c.serial ? this.bak.newest(c.serial) : null;
        c.panel.send({
            t: 'store',
            hist: !!this.hist,
            bak: !!this.bak,
            last: last ? last.ts : 0,
            slides: Math.max(0, this.slideCount),
            img: true,
            fw: n ? { version: n.version, size: n.size, notes: this.fw ? this.fw.notes : '' } : null,
            fwOk: !!(this.fw && this.fw.checked),
        });
    }

    /** Neuen Stand an alle verbundenen Panels */
    sendStoreAll() {
        for (const c of this.a.ctx) {
            if (c.type === 'wandpanel' && c.panel.connected) {
                this.sendStore(c);
            }
        }
    }

    // ---------------- Verläufe ----------------

    /** Nach dem Start: alle Datenpunkte mit eingeschalteter Aufzeichnung */
    async resumeHistory() {
        const view = await this.a.getObjectViewAsync('system', 'custom', {});
        for (const r of (view && view.rows) || []) {
            if (r && r.value && r.value[this.ns]) {
                const o = await this.a.getForeignObjectAsync(r.id).catch(() => null);
                await this.applyCustom(r.id, o && o.common);
            }
        }
        const n = this.hist ? this.hist.live.size : 0;
        this.a.log.info(`Verläufe: ${n} Datenpunkt(e) werden aufgezeichnet`);
    }

    /**
     * Einstellungen am Zahnrad eines Datenpunkts übernehmen
     *
     * @param {string} id ioBroker-ID
     * @param {any} common common des Objekts (null = gelöscht)
     */
    async applyCustom(id, common) {
        const h = this.hist;
        if (!h) {
            return;
        }
        const cu = common && common.custom && common.custom[this.ns];
        if (cu && cu.enabled) {
            const was = h.live.has(id);
            h.start(id, {
                type: common.type,
                mode: cu.mode || (common.type === 'boolean' ? 'change' : 'interval'),
                minDelta: cu.minDelta,
                auto: !!cu.auto,
            });
            if (!was) {
                await this.a.subscribeForeignStatesAsync(id);
                const s = await this.a.getForeignStateAsync(id).catch(() => null);
                if (s) {
                    h.sample(id, s.val, Date.now());
                }
            }
        } else if (h.live.has(id)) {
            h.stop(id);
            // merken, dass es jemand abgeschaltet hat: sonst käme es über die Diagramm-Kachel gleich wieder
            if (this.db) {
                this.db.run('UPDATE series SET autoOff = 1 WHERE oid = ?', id);
            }
            if (!this.a.subs.has(id)) {
                await this.a.unsubscribeForeignStatesAsync(id);
            }
        }
    }

    /**
     * @param {string} id ioBroker-ID
     * @param {any} obj Objekt oder null
     */
    onObjectChange(id, obj) {
        const cu = obj && obj.common && obj.common.custom && obj.common.custom[this.ns];
        if (this.hist && (cu || this.hist.live.has(id))) {
            this.applyCustom(id, obj && obj.common).catch(e => this.a.log.warn(`Verlauf ${id}: ${e.message}`));
        }
    }

    /**
     * @param {string} id ioBroker-ID
     * @param {ioBroker.State} state Wert
     */
    onState(id, state) {
        if (this.hist && this.hist.live.has(id)) {
            this.hist.sample(id, state.val, state.ts);
        }
        this.pictureAgain(id, state);
    }

    /**
     * Wird der Datenpunkt für einen Verlauf gebraucht (dann nicht abbestellen)?
     *
     * @param {string} id ioBroker-ID
     */
    needs(id) {
        return !!this.hist && this.hist.live.has(id);
    }

    /**
     * Aufzeichnung für alle Diagramm-Linien eines Panels einschalten
     *
     * @param {any} c Kontext
     */
    async syncCharts(c) {
        if (!this.hist || !this.db || this.a.config.histAuto === false) {
            return;
        }
        let ids;
        try {
            ids = chartStates(await c.panel.rest('/api/layout'));
        } catch (e) {
            this.a.log.debug(`${c.label()}: Layout nicht lesbar – ${e.message}`);
            return;
        }
        for (const id of ids) {
            const ser = this.hist.series(id);
            if (this.hist.live.has(id) || (ser && ser.autoOff)) {
                continue;
            }
            const o = await this.a.getForeignObjectAsync(id).catch(() => null);
            if (!o || o.type !== 'state') {
                continue;
            }
            const s = await this.a.getForeignStateAsync(id).catch(() => null);
            if (o.common.type === 'string' && s && toNum(s.val) === undefined) {
                continue; // Text lässt sich nicht als Linie zeichnen
            }
            const cu = {
                enabled: true,
                mode: o.common.type === 'boolean' ? 'change' : 'interval',
                minDelta: 0,
                auto: true,
            };
            await this.a.extendForeignObjectAsync(id, { common: { custom: { [this.ns]: cu } } });
            await this.applyCustom(id, { ...o.common, custom: { [this.ns]: cu } });
            this.a.log.info(`Verlauf: ${id} wird jetzt aufgezeichnet (Diagramm auf ${c.label()})`);
        }
    }

    // ---------------- Sicherung ----------------

    /**
     * Automatische Sicherung in Kürze (mehrere Änderungen werden zusammengefasst)
     *
     * @param {any} c Kontext
     * @param {number} ms Wartezeit
     */
    backupSoon(c, ms) {
        if (!this.bak || !c.store || c.type !== 'wandpanel' || this.a.config.bakEnabled === false) {
            return;
        }
        if (c.bakTimer) {
            clearTimeout(c.bakTimer);
        }
        c.bakTimer = setTimeout(() => {
            c.bakTimer = null;
            if (c.panel.connected && !c.fresh) {
                this.backup(c, false).catch(e => {
                    this.a.log.warn(`${c.label()}: Sicherung fehlgeschlagen – ${e.message}`);
                    this.a.setLastError(c, `Sicherung: ${e.message}`);
                });
            }
        }, ms);
    }

    /**
     * Panel jetzt sichern
     *
     * @param {any} c Kontext
     * @param {boolean} manual auch ohne Änderung
     * @returns {Promise<string>} Meldung
     */
    async backup(c, manual) {
        if (!this.bak) {
            throw new Error('Datenbank nicht verfügbar');
        }
        if (!c.store) {
            throw new Error('Das Panel braucht dafür Firmware 0.19.0 oder neuer');
        }
        if (!c.panel.connected) {
            throw new Error('Panel nicht verbunden');
        }
        if (c.bakRun) {
            throw new Error('Es läuft schon eine Sicherung');
        }
        c.bakRun = true;
        try {
            const r = await this.bak.create(c.panel, { manual });
            const text = `${c.label()}: gesichert (${r.files} Dateien${r.secrets ? '' : ', ohne Passwörter – dafür am Panel einen API-Schlüssel oder ein Web-Passwort setzen'})`;
            if (r.created) {
                this.a.log.info(text);
            }
            await this.setLastBackup(c);
            this.sendStore(c);
            return text;
        } finally {
            c.bakRun = false;
        }
    }

    /** @param {any} c Kontext */
    async setLastBackup(c) {
        const last = this.bak && c.serial ? this.bak.newest(c.serial) : null;
        if (last) {
            await this.a.setStateChangedAsync(`${c.serial}.info.lastBackup`, Number(last.ts), true);
        }
    }

    /**
     * Einem frischen Panel die passendste Sicherung anbieten: eigene, sonst gleiches Gerät, sonst irgendeine
     *
     * @param {any} c Kontext
     */
    offerBackup(c) {
        if (!this.bak || this.a.config.bakEnabled === false) {
            return;
        }
        const list = this.bak.list();
        const b = list.find(x => x.serial === c.serial) || list.find(x => x.board === c.board) || list[0];
        if (b) {
            c.panel.send({ t: 'bakoffer', id: b.id, name: b.name, ts: b.ts, same: b.serial === c.serial });
        }
    }

    /**
     * Sicherung zurückspielen
     *
     * @param {any} c Kontext des Ziels
     * @param {any} id Nummer der Sicherung
     * @returns {Promise<string>} Meldung
     */
    async restore(c, id) {
        if (!this.bak) {
            throw new Error('Datenbank nicht verfügbar');
        }
        if (!c.store) {
            throw new Error('Das Panel braucht dafür Firmware 0.19.0 oder neuer');
        }
        if (c.bakRun) {
            throw new Error('Es läuft gerade eine Sicherung');
        }
        c.bakRun = true;
        if (c.bakTimer) {
            clearTimeout(c.bakTimer);
            c.bakTimer = null;
        }
        const show = (text, pct) => c.panel.send({ t: 'progress', text, pct });
        try {
            const b = this.bak.get(Number(id));
            show('Sicherung wird übernommen', 2);
            const notes = await this.bak.restore(Number(id), c.panel, pct =>
                show(pct < 100 ? 'Sicherung wird übernommen' : 'Fertig – Neustart', pct),
            );
            const text = `${c.label()}: Sicherung „${b.name}“ vom ${when(b.ts)} übernommen, Panel startet neu${notes.length ? ` (${notes.join('; ')})` : ''}`;
            this.a.log.info(text);
            return text;
        } catch (e) {
            show('', -1);
            c.panel.send({ t: 'toast', text: `Übernehmen fehlgeschlagen: ${e.message}`, ms: 6000 });
            this.a.setLastError(c, `Sicherung: ${e.message}`);
            throw e;
        } finally {
            c.bakRun = false;
        }
    }

    // ---------------- Ereignisse ----------------

    /**
     * @param {any} c Kontext
     * @param {any} list [{t: ms, m: Text}]
     */
    async addEvents(c, list) {
        if (!this.db || !c.serial || !Array.isArray(list)) {
            return;
        }
        const db = this.db;
        const rows = list
            .slice(0, 200)
            .map(e => [Number(e.t) > 1.6e12 ? Number(e.t) : Date.now(), String(e.m || '').slice(0, 300)])
            .filter(e => e[1]);
        if (!rows.length) {
            return;
        }
        db.tx(() => {
            for (const [ts, msg] of rows) {
                db.run('INSERT INTO events (serial, ts, msg) VALUES (?, ?, ?)', c.serial, ts, msg);
            }
        });
        await this.a.setStateAsync(`${c.serial}.info.lastEvent`, {
            val: String(rows[rows.length - 1][1]),
            ts: Number(rows[rows.length - 1][0]),
            ack: true,
        });
    }

    // ---------------- Diashow ----------------

    /**
     * Bilder im Dateispeicher der Instanz
     *
     * @param {string} dir Ordner
     * @param {number} depth Tiefe
     * @returns {Promise<{name: string, size: number, t: number}[]>} Dateien
     */
    async listFiles(dir, depth) {
        /** @type {any[]} */
        let list;
        try {
            list = await this.a.readDirAsync(this.ns, dir);
        } catch {
            return []; // Ordner gibt es noch nicht
        }
        const out = [];
        for (const f of list || []) {
            const name = `${dir}/${f.file}`;
            if (f.isDir) {
                if (depth < 3) {
                    out.push(...(await this.listFiles(name, depth + 1)));
                }
            } else {
                out.push({ name, size: (f.stats && f.stats.size) || 0, t: f.modifiedAt || 0 });
            }
        }
        return out;
    }

    /** @param {number} ms Wartezeit, bis nach neuen Bildern gesehen wird */
    slidesSoon(ms) {
        if (this.slideTimer) {
            clearTimeout(this.slideTimer);
        }
        this.slideTimer = setTimeout(() => {
            this.slideTimer = null;
            this.slidesChanged().catch(() => undefined);
        }, ms);
    }

    /** Bilderliste neu einlesen; bei Änderung den Panels melden */
    async slidesChanged() {
        if (!this.slides) {
            return;
        }
        const n = await this.slides.scan(true);
        if (n !== this.slideCount) {
            this.slideCount = n;
            this.sendStoreAll();
        }
    }

    /**
     * Nächstes Bild ans Panel
     *
     * @param {any} c Kontext
     * @param {any} m {w, h, shuffle}
     */
    async sendSlide(c, m) {
        if (c.sliding) {
            return;
        }
        c.sliding = true;
        try {
            const img = this.slides ? await this.slides.next(c.serial, m.w, m.h, !!m.shuffle) : null;
            if (!img) {
                c.panel.send({ t: 'slide', none: true });
            } else {
                await c.panel.postBuffer('/api/slide', img);
            }
        } catch (e) {
            c.panel.send({ t: 'slide', error: e.message });
            throw e;
        } finally {
            c.sliding = false;
        }
    }

    // ---------------- Bild-Kacheln ----------------

    /**
     * Bild für eine Kachel
     *
     * @param {any} c Kontext
     * @param {any} m {n: Nummer der Anfrage, id: Datenpunkt, w, h, fit, tag: Prüfsumme des Bildes, das dort schon liegt}
     */
    async sendPicture(c, m) {
        const reply = r => c.panel.send({ t: 'img', n: m.n, ...r });
        const id = String(m.id || '');
        try {
            c.pics = (c.pics || new Set()).add(id);
            const s = await this.a.getForeignStateAsync(id);
            const p = await this.pictures.get(s && s.val, m.w, m.h, m.fit);
            if (!p) {
                reply({ none: true });
            } else if (p.tag === m.tag) {
                reply({ same: true });
            } else {
                // Kopf statt Parameter in der Adresse: die wertet der Webserver des Panels bei Rohdaten nicht aus
                const head = `WPI1 ${Number(m.n) || 0} ${p.w} ${p.h} ${p.cf} ${p.tag}`.padEnd(64);
                await c.panel.postBuffer('/api/tileimg', Buffer.concat([Buffer.from(head, 'latin1'), p.data]));
            }
            c.picErr = '';
        } catch (e) {
            reply({ error: e.message });
            // bei einer Kamera, die jede Minute fehlt, nicht jede Minute dasselbe melden
            const err = `${id}: ${e.message}`;
            if (c.picErr !== err) {
                c.picErr = err;
                throw new Error(err);
            }
        }
    }

    /**
     * Datenpunkt geschrieben, aber mit demselben Wert: Unter der Adresse kann trotzdem ein neues Bild liegen
     *
     * @param {string} id ioBroker-ID
     * @param {any} state Zustand
     */
    pictureAgain(id, state) {
        if (state.lc === state.ts || (this.a.config.onlyAck && !state.ack)) {
            return; // ein geänderter Wert geht ohnehin ans Panel
        }
        for (const c of this.a.subs.get(id) || []) {
            if (c.pics && c.pics.has(id)) {
                c.panel.send({ t: 'img', id, new: true });
            }
        }
    }

    // ---------------- Firmware ----------------

    /**
     * „Update verfügbar“ eines Panels schreiben. Auch nach jeder Statusabfrage, denn beim Start kann die Prüfung
     * fertig sein, bevor das Panel verbunden ist, und nach einem Update ändert sich die installierte Version.
     *
     * @param {any} c Gerät
     * @returns {Promise<boolean>} false, wenn das Release (noch) nicht bekannt ist
     */
    async writeFirmwareState(c) {
        if (!this.fw || !this.fw.assets[c.board]) {
            return false;
        }
        await this.a.setStateChangedAsync(
            `${c.serial}.info.updateAvailable`,
            !!this.fw.newer(c.board, c.version),
            true,
        );
        await this.a.setStateChangedAsync(`${c.serial}.info.latestVersion`, this.fw.version, true);
        return true;
    }

    /**
     * Auf GitHub nachsehen und das Ergebnis an die Panels geben
     *
     * @param {boolean} [byHand] von Hand ausgelöst: Fehler melden
     */
    async checkFirmware(byHand) {
        if (!this.fw) {
            throw new Error('Firmware über den Adapter ist in den Einstellungen abgeschaltet');
        }
        // mehrere Panels können gleichzeitig fragen
        if (!byHand || Date.now() - this.fw.checked > 30000) {
            try {
                await this.fw.check();
            } catch (e) {
                this.a.log[byHand ? 'warn' : 'debug'](`Firmware-Prüfung: ${e.message}`);
                for (const c of byHand ? this.a.ctx : []) {
                    if (c.store && c.panel.connected) {
                        c.panel.send({ t: 'fwerr', msg: e.message });
                    }
                }
                throw e;
            }
        }
        this.sendStoreAll();
        for (const c of this.a.ctx) {
            if (c.type === 'wandpanel' && c.serial && c.board) {
                await this.writeFirmwareState(c);
            }
        }
    }

    /**
     * Firmware aus dem Zwischenspeicher aufs Panel bringen
     *
     * @param {any} c Kontext
     * @returns {Promise<string>} Meldung
     */
    async install(c) {
        try {
            if (!this.fw) {
                throw new Error('Firmware über den Adapter ist abgeschaltet');
            }
            if (!this.fw.checked) {
                await this.fw.check();
            }
            if (!this.fw.newer(c.board, c.version)) {
                throw new Error('keine neuere Firmware vorhanden');
            }
            const f = await this.fw.get(c.board);
            this.a.log.info(`${c.label()}: Firmware ${f.version} wird übertragen (${mb(f.data.length)})`);
            await c.panel.postFile('/api/update', f.name, f.data, 300000);
            const text = `${c.label()}: Firmware ${f.version} installiert, Panel startet neu`;
            this.a.log.info(text);
            return text;
        } catch (e) {
            c.panel.send({ t: 'fwerr', msg: e.message });
            this.a.setLastError(c, `Firmware: ${e.message}`);
            throw e;
        }
    }

    // ---------------- Web-Oberfläche des Panels ----------------

    /**
     * Anfrage aus der Web-Oberfläche (das Panel reicht sie mit "to" weiter)
     *
     * @param {any} c Kontext
     * @param {any} m {to, req, cmd, ...}
     */
    async uiQuery(c, m) {
        const reply = r => {
            const o = { t: 'iobr', to: m.to, req: m.req, ...r };
            const big = Buffer.byteLength(JSON.stringify(o)) > MSG_MAX;
            c.panel.send(big ? { t: 'iobr', to: m.to, req: m.req, error: 'Antwort zu groß' } : o);
        };
        try {
            switch (m.cmd) {
                case 'backups':
                    reply({
                        list: (this.bak ? this.bak.list() : [])
                            .sort((x, y) => Number(y.serial === c.serial) - Number(x.serial === c.serial))
                            .slice(0, 40)
                            .map(b => ({ ...b, same: b.serial === c.serial })),
                        auto: this.a.config.bakEnabled !== false,
                        ok: !!this.bak,
                        slides: Math.max(0, this.slideCount),
                        instance: this.ns,
                    });
                    break;
                case 'backup':
                    reply({ msg: await this.backup(c, true) });
                    break;
                case 'restore':
                    reply({ msg: 'Sicherung wird übernommen' });
                    await this.restore(c, m.id);
                    break;
                case 'picsave': {
                    const n = String(m.id || '').replace(/[^0-9a-z]/gi, '') || String(Date.now());
                    const img = await c.panel.getBuffer('/api/picsum.jpg');
                    await this.a.writeFileAsync(this.ns, `${SLIDE_DIR}/picsum-${n}.jpg`, img);
                    await this.slidesChanged();
                    reply({ msg: `In ioBroker gespeichert (${SLIDE_DIR}/picsum-${n}.jpg)` });
                    break;
                }
                case 'images':
                    reply(await this.imageList(m));
                    break;
                case 'thumb': {
                    const img = await this.needSlides().thumb(m.key, m.w, m.h);
                    reply({ img: img.toString('base64') });
                    break;
                }
                case 'tileimg': {
                    const s = await this.a.getForeignStateAsync(String(m.id || ''));
                    const bg = /^#[0-9a-f]{6}$/i.test(m.bg) ? m.bg : '#262a33';
                    const p = await this.pictures.get(s && s.val, m.w, m.h, m.fit, bg);
                    reply(p ? { img: p.data.toString('base64'), w: p.w, h: p.h } : { none: true });
                    break;
                }
                case 'bgset':
                    reply({ msg: await this.setBackground(c, m) });
                    break;
                default:
                    reply({ error: 'unbekannte Anfrage' });
            }
        } catch (e) {
            reply({ error: e.message });
        }
    }

    /** @returns {Slides} Bilder; Fehler, wenn sie abgeschaltet sind */
    needSlides() {
        if (!this.slides) {
            throw new Error('Die Bilder für die Panels sind in den Adapter-Einstellungen (Diashow) abgeschaltet');
        }
        return this.slides;
    }

    /**
     * Bilder für die Auswahl im Designer, seitenweise
     *
     * @param {any} m {q: Suchtext, off: ab, n: Anzahl}
     */
    async imageList(m) {
        const s = this.needSlides();
        await this.slidesChanged();
        const words = String(m.q || '')
            .toLowerCase()
            .split(/\s+/)
            .filter(Boolean);
        const name = i => i.label.replace(`${SLIDE_DIR}/`, '');
        const hits = s.items.filter(i => words.every(w => name(i).toLowerCase().includes(w)));
        const off = Math.max(0, Math.round(Number(m.off)) || 0),
            n = Math.max(1, Math.min(48, Math.round(Number(m.n)) || 24));
        return {
            total: hits.length,
            off,
            list: hits.slice(off, off + n).map(i => ({ key: i.key, name: name(i).slice(-70) })),
        };
    }

    /**
     * Bild als Hintergrund aufs Panel legen. Es liegt danach im Speicher des Panels und braucht ioBroker nicht mehr.
     *
     * @param {any} c Kontext
     * @param {any} m {key, dark, page: Name des Seitenbilds oder leer = allgemeiner Hintergrund}
     * @returns {Promise<string>} Meldung
     */
    async setBackground(c, m) {
        const page = String(m.page || '');
        if (page && !/^[a-z0-9_-]{1,24}$/i.test(page)) {
            throw new Error('Name ungültig');
        }
        const w = c.w || 480,
            h = c.h || 480;
        const data = await this.needSlides().background(m.key, w, h, Number(m.dark) || 0);
        await c.panel.postFile(page ? `/api/bgs/${page}` : '/api/bg', 'bild.rgb565', data, 60000);
        return 'Bild übernommen';
    }

    // ---------------- Nachrichten (Admin, eCharts, Skripte) ----------------

    /**
     * @param {string} cmd Befehl
     * @param {any} m Inhalt
     * @returns {Promise<any>|any} Antwort; undefined = nicht zuständig
     */
    message(cmd, m) {
        m = m || {};
        switch (cmd) {
            case 'getHistory':
                return this.msgHistory(m);
            case 'enableHistory':
                return this.msgEnable(m);
            case 'disableHistory':
                return this.msgDisable(m);
            case 'getEnabledDPs':
                return this.msgEnabled();
            case 'backupList':
                return this.bak
                    ? this.bak.list().map(b => ({
                          value: String(b.id),
                          label: `${b.name || b.serial} (${b.serial}) – ${when(b.ts)}${b.kind === 'manual' ? ' – von Hand' : ''}`,
                      }))
                    : [];
            case 'panelList':
                return this.panelList();
            case 'panelListAll':
                return [{ value: '*', label: 'alle' }, ...this.panelList()];
            case 'backupHtml':
                return this.htmlBackups();
            case 'logHtml':
                return this.htmlLog(m);
            case 'dbHtml':
                return this.htmlDb();
            case 'slidesHtml':
                return this.htmlSlides();
            case 'backupNow':
                return this.msgPanel(m.serial, c => this.backup(c, true));
            case 'backupRestore':
                return this.msgPanel(m.serial, c => this.restore(c, m.id));
            case 'backupDelete':
                return Promise.resolve().then(() => {
                    if (!this.bak) {
                        throw new Error('Datenbank nicht verfügbar');
                    }
                    this.bak.remove(Number(m.id));
                    return { result: 'Sicherung gelöscht' };
                });
            default:
                return undefined;
        }
    }

    /** @returns {{value: string, label: string}[]} Panels zur Auswahl */
    panelList() {
        return this.a.ctx
            .filter(c => c.type === 'wandpanel' && c.serial)
            .map(c => ({
                value: c.serial,
                label: `${c.label()} (${c.serial})${c.panel.connected ? '' : ' – nicht verbunden'}`,
            }));
    }

    /**
     * Befehl für ein ausgewähltes Panel
     *
     * @param {string} serial Seriennummer
     * @param {(c: any) => Promise<string>} fn Aufgabe
     */
    async msgPanel(serial, fn) {
        const c = this.a.ctx.find(x => x.type === 'wandpanel' && x.serial && x.serial === serial);
        if (!c) {
            throw new Error('Panel auswählen');
        }
        return { result: await fn(c) };
    }

    /** @param {any} m {id, options} */
    msgHistory(m) {
        if (!this.hist) {
            return { result: [], step: null, error: 'Aufzeichnung ist aus' };
        }
        const id = String(m.id || '');
        return { ...this.hist.getHistory(id, m.options || {}), error: null };
    }

    /** @param {any} m {id, options} */
    async msgEnable(m) {
        const o = await this.a.getForeignObjectAsync(String(m.id || ''));
        if (!o || o.type !== 'state') {
            throw new Error('Datenpunkt existiert nicht');
        }
        const op = m.options || {};
        const cu = {
            enabled: true,
            mode: op.mode === 'change' || op.mode === 'interval' ? op.mode : undefined,
            minDelta: Number(op.minDelta || op.changesMinDelta) || 0,
        };
        cu.mode = cu.mode || (o.common.type === 'boolean' ? 'change' : 'interval');
        await this.a.extendForeignObjectAsync(o._id, { common: { custom: { [this.ns]: cu } } });
        await this.applyCustom(o._id, { ...o.common, custom: { [this.ns]: cu } });
        return { success: true };
    }

    /** @param {any} m {id} */
    async msgDisable(m) {
        const o = await this.a.getForeignObjectAsync(String(m.id || ''));
        if (!o) {
            throw new Error('Datenpunkt existiert nicht');
        }
        await this.a.extendForeignObjectAsync(o._id, { common: { custom: { [this.ns]: { enabled: false } } } });
        await this.applyCustom(o._id, o && { ...o.common, custom: {} });
        return { success: true };
    }

    /** Alle Datenpunkte mit Aufzeichnung (wie beim Adapter history) */
    msgEnabled() {
        /** @type {Record<string, any>} */
        const out = {};
        for (const [id, s] of this.hist ? this.hist.live : []) {
            out[id] = { enabled: true, mode: s.mode, minDelta: s.minDelta };
        }
        return out;
    }

    /** @returns {string} Tabelle der Sicherungen */
    htmlBackups() {
        if (!this.bak) {
            return 'Datenbank nicht verfügbar – siehe Log.';
        }
        const list = this.bak.list();
        if (!list.length) {
            return 'Noch keine Sicherung. Sie entsteht von selbst, sobald ein Panel mit Firmware 0.19.0 oder neuer verbunden ist.';
        }
        const td = 'style="padding:2px 12px 2px 0"';
        return `<table><tr>${['Panel', 'Seriennummer', 'Gerät', 'Firmware', 'Zeit', 'Art', 'Umfang', 'Passwörter'].map(h => `<th align="left" ${td}>${h}</th>`).join('')}</tr>${list
            .map(
                b =>
                    `<tr>${[
                        esc(b.name),
                        esc(b.serial),
                        esc(BOARDS[b.board] || b.board),
                        esc(b.version),
                        when(b.ts),
                        b.kind === 'manual' ? 'von Hand' : 'automatisch',
                        `${b.files} Dateien, ${mb(b.size)}`,
                        b.secrets ? 'ja, verschlüsselt' : 'nein',
                    ]
                        .map(x => `<td ${td}>${x}</td>`)
                        .join('')}</tr>`,
            )
            .join('')}</table>`;
    }

    /**
     * @param {any} m {serial, days, text}
     * @returns {string} Tabelle der Ereignisse
     */
    htmlLog(m) {
        if (!this.db) {
            return 'Datenbank nicht verfügbar – siehe Log.';
        }
        const days = Math.max(1, Math.min(3650, Number(m.days) || 1));
        const serial = m.serial && m.serial !== '*' ? String(m.serial) : '';
        const text = String(m.text || '').trim();
        const like = `%${text.replace(/[\\%_]/g, ch => `\\${ch}`)}%`;
        const rows = this.db.all(
            `SELECT serial, ts, msg FROM events WHERE ts >= ? AND (? = '' OR serial = ?) AND msg LIKE ? ESCAPE '\\'
             ORDER BY ts DESC, id DESC LIMIT 1000`,
            Date.now() - days * DAY,
            serial,
            serial,
            like,
        );
        if (!rows.length) {
            return 'Keine Ereignisse in diesem Zeitraum.';
        }
        const name = new Map(this.a.ctx.filter(c => c.serial).map(c => [c.serial, c.label()]));
        const td = 'style="padding:1px 12px 1px 0;white-space:nowrap"';
        return `<table>${rows
            .map(
                r =>
                    `<tr><td ${td}>${when(r.ts)}</td><td ${td}>${esc(name.get(r.serial) || r.serial)}</td><td>${esc(r.msg)}</td></tr>`,
            )
            .join('')}</table>${rows.length === 1000 ? '<p>Nur die neuesten 1000 Einträge.</p>' : ''}`;
    }

    /** @returns {Promise<string>} Bilder, die die Panels bekommen, und solche, die nicht gehen */
    async htmlSlides() {
        if (!this.slides) {
            return 'Die Diashow ist abgeschaltet.';
        }
        await this.slidesChanged();
        const list = this.slides.items,
            bad = [...this.slides.bad.values()];
        const name = s => esc(s.replace(`${SLIDE_DIR}/`, ''));
        const more = list.length > 100 ? `<li>… und ${list.length - 100} weitere</li>` : '';
        return `<p>${list.length === 1 ? '1 Bild' : `${list.length} Bilder`} für die Panels</p>${
            list.length
                ? `<ul>${list
                      .slice(0, 100)
                      .map(i => `<li>${name(i.label)}</li>`)
                      .join('')}${more}</ul>`
                : ''
        }${
            bad.length
                ? `<p>Nicht verwendbar:</p><ul>${bad.map(b => `<li>${name(b.label)} – ${esc(b.error)}</li>`).join('')}</ul>`
                : ''
        }`;
    }

    /** @returns {string} Überblick über die Datenbank */
    htmlDb() {
        if (!this.db) {
            return 'Datenbank nicht verfügbar – siehe Log.';
        }
        const list = this.msgEnabled();
        const first = this.db.get(
            'SELECT min(ts) AS t FROM (SELECT min(ts) AS ts FROM raw UNION ALL SELECT min(ts) FROM hourly)',
        );
        const ids = Object.keys(list).sort();
        return `<p>${esc(this.db.file)} – ${mb(this.db.size())}${first && first.t ? `, Werte seit ${when(first.t)}` : ''}</p>${
            ids.length
                ? `<ul>${ids.map(i => `<li>${esc(i)} – ${list[i].mode === 'change' ? 'bei jeder Änderung' : 'alle 5 Minuten'}</li>`).join('')}</ul>`
                : '<p>Noch kein Datenpunkt wird aufgezeichnet.</p>'
        }`;
    }
}

module.exports = { Storage, chartStates };
