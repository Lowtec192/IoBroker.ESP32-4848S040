'use strict';

/**
 * Diashow: Bilder aus dem Dateispeicher der Instanz (Ordner "diashow") und auf Wunsch aus einem Ordner auf dem
 * ioBroker-Rechner. Jedes Panel bekommt das nächste Bild fertig verkleinert; die Ergebnisse liegen im Zwischenspeicher.
 */

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { Worker } = require('node:worker_threads');

/** so viele verkleinerte Bilder bleiben auf Vorrat (liegen im Datenordner und damit im ioBroker-Backup) */
const CACHE_MAX = 300;
/** dazu Vorschaubilder für die Auswahl im Designer (je wenige kB) */
const THUMB_MAX = 1000;
const THUMB_BYTES = 8000;
const IMG = /\.(jpe?g|png)$/i;

/** Bilderliste, Reihenfolge je Panel, Zwischenspeicher */
class Slides {
    /**
     * @param {object} o Angaben
     * @param {string} o.cache Ordner für verkleinerte Bilder
     * @param {string} [o.dir] zusätzlicher Ordner auf dem Rechner
     * @param {string} [o.fit] cover oder contain
     * @param {() => Promise<{name: string, size: number, t: number}[]>} o.list Bilder im Dateispeicher der Instanz
     * @param {(name: string) => Promise<Buffer>} o.read Bild daraus lesen
     * @param {(msg: string) => void} o.warn Warnung
     */
    constructor(o) {
        this.o = o;
        this.fit = o.fit === 'contain' ? 'contain' : 'cover';
        /** @type {{key: string, label: string, read: () => Promise<Buffer>}[]} */
        this.items = [];
        this.scanned = 0;
        /** @type {Map<string, {order: string[], last: string}>} */
        this.pos = new Map();
        /** @type {Map<string, {label: string, error: string}>} unlesbare Bilder (nach Schlüssel) */
        this.bad = new Map();
        /** @type {Map<string, Promise<Buffer>>} gerade in Arbeit */
        this.jobs = new Map();
        this.chain = Promise.resolve();
        this.dirWarned = false;
        fs.mkdirSync(o.cache, { recursive: true });
    }

    /**
     * Bilder einlesen
     *
     * @param {boolean} [force] auch wenn die Liste noch frisch ist
     * @returns {Promise<number>} Anzahl
     */
    async scan(force) {
        if (!force && Date.now() - this.scanned < 60000) {
            return this.items.length;
        }
        this.scanned = Date.now();
        const items = [];
        const key = (src, name, size, t) =>
            createHash('sha1').update(`${src}|${name}|${size}|${t}`).digest('hex').slice(0, 20);
        for (const f of await this.o.list().catch(() => [])) {
            if (IMG.test(f.name)) {
                items.push({ key: key('iob', f.name, f.size, f.t), label: f.name, read: () => this.o.read(f.name) });
            }
        }
        if (this.o.dir) {
            try {
                const walk = async (dir, depth) => {
                    for (const e of await fs.promises.readdir(dir, { withFileTypes: true })) {
                        const p = path.join(dir, e.name);
                        if (e.name.startsWith('.') || items.length >= 5000) {
                            continue;
                        }
                        if (e.isDirectory()) {
                            if (depth < 5) {
                                await walk(p, depth + 1);
                            }
                        } else if (IMG.test(e.name)) {
                            const s = await fs.promises.stat(p);
                            items.push({
                                key: key('dir', p, s.size, s.mtimeMs),
                                label: p,
                                read: () => fs.promises.readFile(p),
                            });
                        }
                    }
                };
                await walk(this.o.dir, 0);
                this.dirWarned = false;
            } catch (e) {
                if (!this.dirWarned) {
                    this.dirWarned = true;
                    this.o.warn(`Diashow: Ordner ${this.o.dir} nicht lesbar (${e.message})`);
                }
            }
        }
        const keys = new Set(items.map(i => i.key));
        for (const k of [...this.bad.keys()]) {
            if (!keys.has(k)) {
                this.bad.delete(k); // gelöscht oder ersetzt
            }
        }
        this.items = items.filter(i => !this.bad.has(i.key));
        this.items.sort((a, b) => a.label.localeCompare(b.label));
        return this.items.length;
    }

    /** Verkleinerte Fassungen löschen: von Bildern, die es nicht mehr gibt, und die ältesten, wenn es zu viele werden */
    async clean() {
        await this.scan(true);
        this.trim();
        const keys = new Set(this.items.map(i => i.key));
        for (const f of fs.readdirSync(this.o.cache)) {
            if (!keys.has(f.split('-')[0])) {
                fs.unlinkSync(path.join(this.o.cache, f));
            }
        }
    }

    /** Vorrat begrenzen */
    trim() {
        const list = fs
            .readdirSync(this.o.cache)
            .map(f => ({ f, t: fs.statSync(path.join(this.o.cache, f)).mtimeMs }))
            .sort((a, b) => b.t - a.t);
        const thumbs = list.filter(x => x.f.endsWith('-thumb.jpg')),
            big = list.filter(x => !x.f.endsWith('-thumb.jpg'));
        for (const x of [...big.slice(CACHE_MAX), ...thumbs.slice(THUMB_MAX)]) {
            fs.unlinkSync(path.join(this.o.cache, x.f));
        }
    }

    /**
     * Nächstes Bild für ein Panel
     *
     * @param {string} who Panel
     * @param {number} w Breite
     * @param {number} h Höhe
     * @param {boolean} shuffle zufällige Reihenfolge
     * @returns {Promise<Buffer|null>} JPEG oder null (keine Bilder)
     */
    async next(who, w, h, shuffle) {
        w = Math.max(64, Math.min(1920, Math.round(w) || 480));
        h = Math.max(64, Math.min(1920, Math.round(h) || 480));
        await this.scan();
        let p = this.pos.get(who);
        if (!p) {
            this.pos.set(who, (p = { order: [], last: '' }));
        }
        for (let tries = 0; tries < 20; tries++) {
            const byKey = new Map(this.items.map(i => [i.key, i]));
            if (!byKey.size) {
                return null;
            }
            p.order = p.order.filter(k => byKey.has(k));
            if (!p.order.length) {
                p.order = [...byKey.keys()];
                if (shuffle) {
                    for (let i = p.order.length - 1; i > 0; i--) {
                        const j = Math.floor(Math.random() * (i + 1));
                        [p.order[i], p.order[j]] = [p.order[j], p.order[i]];
                    }
                    if (p.order.length > 1 && p.order[0] === p.last) {
                        p.order.push(/** @type {string} */ (p.order.shift()));
                    }
                }
            }
            const k = /** @type {string} */ (p.order.shift());
            const it = /** @type {any} */ (byKey.get(k));
            try {
                const data = await this.render(it, w, h);
                p.last = k;
                return data;
            } catch (e) {
                this.bad.set(k, { label: it.label, error: e.message });
                this.items = this.items.filter(i => i.key !== k);
                this.o.warn(`Diashow: ${it.label} nicht verwendbar (${e.message})`);
            }
        }
        return null;
    }

    /**
     * Bild mit diesem Schlüssel
     *
     * @param {any} key Schlüssel aus der Liste
     */
    find(key) {
        const it = this.items.find(i => i.key === key);
        if (!it) {
            throw new Error('Das Bild gibt es nicht mehr');
        }
        return it;
    }

    /**
     * Vorschaubild, klein genug für eine WebSocket-Nachricht
     *
     * @param {any} key Schlüssel
     * @param {any} w Breite
     * @param {any} h Höhe
     * @returns {Promise<Buffer>} JPEG
     */
    thumb(key, w, h) {
        const clamp = v => Math.max(32, Math.min(200, Math.round(Number(v)) || 128));
        return this.render(this.find(key), clamp(w), clamp(h), true);
    }

    /**
     * Als Hintergrundbild fürs Panel umrechnen (nicht zwischengespeichert)
     *
     * @param {any} key Schlüssel
     * @param {number} w Breite
     * @param {number} h Höhe
     * @param {number} dark Abdunkeln in %
     * @returns {Promise<Buffer>} RGB565
     */
    async background(key, w, h, dark) {
        const it = this.find(key);
        return this._worker(await it.read(), w, h, { fit: 'cover', raw: true, dark });
    }

    /**
     * @param {{key: string, read: () => Promise<Buffer>}} it Bild
     * @param {number} w Breite
     * @param {number} h Höhe
     * @param {boolean} [thumb] Vorschaubild
     * @returns {Promise<Buffer>} JPEG
     */
    render(it, w, h, thumb) {
        const name = thumb ? `${it.key}-${w}x${h}-thumb.jpg` : `${it.key}-${w}x${h}-${this.fit}.jpg`;
        const file = path.join(this.o.cache, name);
        if (fs.existsSync(file)) {
            return fs.promises.readFile(file);
        }
        const running = this.jobs.get(name);
        if (running) {
            return running;
        }
        // nacheinander: ein großes Foto braucht entpackt leicht 100 MB
        const job = this.chain.then(async () => {
            const src = await it.read();
            const data = await this._worker(
                src,
                w,
                h,
                thumb ? { fit: 'cover', quality: 70, maxBytes: THUMB_BYTES } : { fit: this.fit },
            );
            await fs.promises.writeFile(`${file}.tmp`, data);
            await fs.promises.rename(`${file}.tmp`, file);
            this.trim();
            return data;
        });
        this.chain = job.then(
            () => undefined,
            () => undefined,
        );
        this.jobs.set(name, job);
        const done = () => this.jobs.delete(name);
        job.then(done, done);
        return job;
    }

    /**
     * @param {Buffer} src Original
     * @param {number} w Breite
     * @param {number} h Höhe
     * @param {object} o Angaben für convert()
     * @returns {Promise<Buffer>} Ergebnis
     */
    _worker(src, w, h, o) {
        return new Promise((resolve, reject) => {
            const wk = new Worker(path.join(__dirname, 'image.js'), {
                workerData: { data: src, w, h, ...o },
            });
            const timer = setTimeout(() => {
                wk.terminate().catch(() => undefined);
                reject(new Error('Umrechnen dauert zu lange'));
            }, 60000);
            wk.once('message', m => {
                clearTimeout(timer);
                if (m.ok) {
                    resolve(Buffer.from(m.data));
                } else {
                    reject(new Error(m.error));
                }
            });
            wk.once('error', e => {
                clearTimeout(timer);
                reject(e);
            });
        });
    }
}

module.exports = { Slides };
