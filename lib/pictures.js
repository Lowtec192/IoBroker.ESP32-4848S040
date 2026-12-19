'use strict';

/**
 * Bild-Kacheln: Das Bild steckt in einem Datenpunkt, als Adresse (http/https), als Datei in ioBroker
 * ("/vis.0/main/img/bild.png") oder direkt als data:-URL bzw. Base64. Der Adapter holt es, verkleinert es auf die
 * Größe der Kachel und schickt es dem Panel.
 */

const { createHash } = require('node:crypto');
const { inWorker } = require('./image');

const MAX_BYTES = 15 * 1024 * 1024;
const TIMEOUT = 15000;
/** Vorschau im Designer: muss als Base64 in eine WebSocket-Nachricht passen */
const PREVIEW_BYTES = 9000;

/**
 * Bild aus dem Netz laden
 *
 * @param {string} url http(s)-Adresse, auf Wunsch mit benutzer:passwort@
 * @returns {Promise<Buffer>} Inhalt
 */
async function download(url) {
    const u = new URL(url);
    /** @type {Record<string,string>} */
    const headers = { Accept: 'image/png,image/jpeg;q=0.9,image/*;q=0.2', 'User-Agent': 'ioBroker.esp32-4848s040' };
    if (u.username || u.password) {
        // fetch() lehnt Zugangsdaten in der Adresse ab
        const cred = `${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`;
        headers.Authorization = `Basic ${Buffer.from(cred).toString('base64')}`;
        u.username = u.password = '';
    }
    let r;
    try {
        r = await fetch(u, { headers, signal: AbortSignal.timeout(TIMEOUT) });
        if (!r.ok) {
            throw new Error(`Server antwortet mit ${r.status}`);
        }
        const tooBig = () => new Error(`Bild zu groß (über ${MAX_BYTES >> 20} MB)`);
        if (Number(r.headers.get('content-length')) > MAX_BYTES) {
            throw tooBig();
        }
        const parts = [];
        let n = 0;
        // ein Kamera-Stream endet nie: an der Größe oder am Zeitlimit ist Schluss
        for await (const part of /** @type {any} */ (r.body || [])) {
            n += part.length;
            if (n > MAX_BYTES) {
                throw tooBig();
            }
            parts.push(part);
        }
        return Buffer.concat(parts);
    } catch (e) {
        const err = /** @type {any} */ (e);
        if (r && !r.bodyUsed && r.body) {
            r.body.cancel().catch(() => undefined);
        }
        if (err.name === 'TimeoutError' || err.name === 'AbortError') {
            throw new Error(`keine Antwort nach ${TIMEOUT / 1000} s`);
        }
        throw new Error(err.cause ? `nicht erreichbar (${err.cause.code || err.cause.message})` : err.message);
    }
}

/**
 * Bild zu einem Wert holen
 *
 * @param {any} val Wert des Datenpunkts
 * @param {(adapter: string, name: string) => Promise<any>} readFile Datei aus dem ioBroker-Dateispeicher lesen
 * @returns {Promise<Buffer|null>} Bilddatei, null = Datenpunkt ist leer
 */
async function fetchPicture(val, readFile) {
    const s = val === null || val === undefined ? '' : String(val).trim();
    if (!s) {
        return null;
    }
    if (/^https?:\/\//i.test(s)) {
        return download(s);
    }
    const data = /^data:image\/[^,]*?(;base64)?,/i.exec(s);
    if (data) {
        const rest = s.slice(data[0].length);
        return data[1] ? Buffer.from(rest, 'base64') : Buffer.from(decodeURIComponent(rest), 'latin1');
    }
    if (s.length > 200 && /^[a-z0-9+/\s]+=*$/i.test(s)) {
        return Buffer.from(s, 'base64');
    }
    // "/vis.0/main/bild.png": erster Teil = Adapter bzw. Instanz
    const file = /^\/?([a-z0-9_-]+(?:\.[a-z0-9_-]+)*)\/([^?#]+)/i.exec(s);
    if (file && !file[2].split('/').includes('..')) {
        let r;
        try {
            r = await readFile(file[1], file[2]);
        } catch {
            throw new Error(`Datei ${s.slice(0, 80)} gibt es in ioBroker nicht`);
        }
        return Buffer.from(r && r.file !== undefined ? r.file : r);
    }
    throw new Error('Der Datenpunkt enthält keine Bildadresse');
}

/** Bilder nacheinander umrechnen: entpackt braucht ein großes Foto leicht 100 MB */
class Pictures {
    /** @param {(adapter: string, name: string) => Promise<any>} readFile Datei aus dem ioBroker-Dateispeicher lesen */
    constructor(readFile) {
        this.readFile = readFile;
        /** @type {Promise<any>} */
        this.chain = Promise.resolve();
    }

    /**
     * @param {any} val Wert des Datenpunkts
     * @param {any} w Breite der Kachel
     * @param {any} h Höhe der Kachel
     * @param {any} fit cover = füllen, sonst ganz zeigen
     * @param {string} [bg] Vorschau: JPEG vor dieser Farbe
     * @returns {Promise<{data: Buffer, w: number, h: number, cf: string, tag: string}|null>} null = Datenpunkt leer
     */
    async get(val, w, h, fit, bg) {
        const size = v => Math.max(16, Math.min(1024, Math.round(Number(v)) || 16));
        const src = await fetchPicture(val, this.readFile);
        if (!src) {
            return null;
        }
        const job = this.chain.then(() =>
            inWorker(src, size(w), size(h), {
                tile: true,
                fit: fit === 'cover' ? 'cover' : 'contain',
                ...(bg ? { bg, maxBytes: PREVIEW_BYTES, quality: 80 } : {}),
            }),
        );
        this.chain = job.catch(() => undefined);
        const p = await job;
        return {
            ...p,
            tag: createHash('sha1').update(`${p.w}x${p.h}|${p.cf}|`).update(p.data).digest('hex').slice(0, 12),
        };
    }
}

module.exports = { Pictures, fetchPicture };
