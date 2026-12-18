'use strict';

/**
 * Firmware der Wandpanels: neueste Version aus den GitHub-Releases holen und im Datenordner bereithalten.
 * Das Panel muss dann selbst keine (speicherhungrige) HTTPS-Verbindung aufbauen.
 */

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const REPO = 'Lowtec192/ESP32-4848S040';
/** Kennung aus der Panel-Firmware -> Anfang des Dateinamens im Release */
const FILES = { '4848s040': 'Wandpanel', pandatouch: 'PandaTouch' };

/**
 * @param {string} a Version
 * @param {string} b Version
 * @returns {number} <0, 0, >0
 */
function compareVersions(a, b) {
    const p = v =>
        String(v || '')
            .replace(/^v/, '')
            .split('.')
            .map(x => parseInt(x, 10) || 0);
    const x = p(a),
        y = p(b);
    for (let i = 0; i < 3; i++) {
        if ((x[i] || 0) !== (y[i] || 0)) {
            return (x[i] || 0) - (y[i] || 0);
        }
    }
    return 0;
}

/** Zwischenspeicher für Firmware-Dateien */
class Firmware {
    /**
     * @param {{dir: string, api?: string}} o Ordner, für Tests andere Adresse der Release-Auskunft
     */
    constructor(o) {
        this.dir = o.dir;
        this.api = o.api || `https://api.github.com/repos/${REPO}/releases/latest`;
        this.version = '';
        this.notes = '';
        /** @type {Record<string, {version: string, url: string, size: number, sha: string}>} */
        this.assets = {};
        this.checked = 0;
        fs.mkdirSync(this.dir, { recursive: true });
    }

    /** Neuestes Release abfragen */
    async check() {
        const r = await fetch(this.api, {
            headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'ioBroker.esp32-4848s040' },
            signal: AbortSignal.timeout(20000),
        });
        if (!r.ok) {
            throw new Error(r.status === 404 ? 'noch kein Release vorhanden' : `GitHub antwortet mit HTTP ${r.status}`);
        }
        /** @type {any} */
        const d = await r.json();
        this.version = String(d.tag_name || '').replace(/^v/, '');
        this.notes = String(d.body || '').slice(0, 600);
        this.assets = {};
        for (const [board, file] of Object.entries(FILES)) {
            const a = (d.assets || []).find(x => x.name === `${file}-${this.version}.bin`);
            if (a) {
                this.assets[board] = {
                    version: this.version,
                    url: a.browser_download_url,
                    size: a.size,
                    sha: String(a.digest || '').replace(/^sha256:/, ''),
                };
            }
        }
        this.checked = Date.now();
    }

    /**
     * Neuere Firmware für ein Panel
     *
     * @param {string} board Kennung
     * @param {string} version installierte Version
     * @returns {{version: string, url: string, size: number, sha: string}|null} Angebot
     */
    newer(board, version) {
        const a = this.assets[board];
        return a && compareVersions(a.version, version) > 0 ? a : null;
    }

    /**
     * Datei bereitstellen (laden, prüfen, aufheben)
     *
     * @param {string} board Kennung
     * @returns {Promise<{name: string, version: string, data: Buffer}>} Firmware
     */
    async get(board) {
        const a = this.assets[board];
        if (!a) {
            throw new Error('Für dieses Panel gibt es im neuesten Release keine Firmware');
        }
        const name = `${FILES[board]}-${a.version}.bin`;
        const file = path.join(this.dir, name);
        const ok = data =>
            data.length === a.size &&
            data[0] === 0xe9 &&
            (!a.sha || createHash('sha256').update(data).digest('hex') === a.sha);
        if (fs.existsSync(file)) {
            const data = fs.readFileSync(file);
            if (ok(data)) {
                return { name, version: a.version, data };
            }
        }
        const r = await fetch(a.url, {
            headers: { 'User-Agent': 'ioBroker.esp32-4848s040' },
            signal: AbortSignal.timeout(180000),
        });
        if (!r.ok) {
            throw new Error(`Download fehlgeschlagen (HTTP ${r.status})`);
        }
        const data = Buffer.from(await r.arrayBuffer());
        if (!ok(data)) {
            throw new Error('Prüfsumme der geladenen Firmware stimmt nicht');
        }
        // ältere Versionen desselben Panels wegräumen
        for (const f of fs.readdirSync(this.dir)) {
            if (f.startsWith(`${FILES[board]}-`)) {
                fs.unlinkSync(path.join(this.dir, f));
            }
        }
        fs.writeFileSync(file, data);
        return { name, version: a.version, data };
    }
}

module.exports = { Firmware, compareVersions };
