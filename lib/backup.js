'use strict';

/**
 * Sicherung der Panels im Adapter.
 *
 * Eine Sicherung = Einstellungen (verschlüsselt) und die Dateien des internen Speichers (Layout, Bilder, Icons).
 * Dateien liegen einmal je Inhalt unter <daten>/sicherung/<xx>/<sha256>; das Verzeichnis steht in der Datenbank.
 */

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

/** was nie wiederhergestellt wird: WLAN (das Panel ist ja schon im Netz) und reine Anzeigefelder */
const DROP = ['ssid', 'wifiPass', 'hostnameDefault', 'wifiPassSet', 'webPassSet', 'apiKeySet', 'menuPinSet'];
/** gehört zum Gerät, nicht zum Inhalt: bei einem anderen Board nicht übernehmen */
const HARDWARE = [
    'rotation',
    'pclkMHz',
    'bounceLines',
    'blFreq',
    'blMin',
    'blMax',
    'relays',
    'relayInvert',
    'buzzerPin',
    'buzzerPassive',
    'palmPoints',
    'palmSize',
];

/** Sicherungen anlegen, auflisten, zurückspielen */
class Backups {
    /**
     * @param {object} o Angaben
     * @param {import('./db').Db} o.db Datenbank
     * @param {string} o.dir Ordner für die Dateien
     * @param {(s: string) => string} o.encrypt verschlüsseln
     * @param {(s: string) => string} o.decrypt entschlüsseln
     * @param {number} [o.keep] so viele je Panel behalten
     */
    constructor(o) {
        this.db = o.db;
        this.dir = o.dir;
        this.encrypt = o.encrypt;
        this.decrypt = o.decrypt;
        this.keep = Math.max(1, Number(o.keep) || 10);
        fs.mkdirSync(this.dir, { recursive: true });
    }

    /**
     * @param {string} sha Prüfsumme
     * @returns {string} Pfad der Datei
     */
    blob(sha) {
        return path.join(this.dir, sha.slice(0, 2), sha);
    }

    /**
     * Panel sichern
     *
     * @param {import('./panel').Panel} panel Verbindung
     * @param {{manual?: boolean}} [o] manual: auch ohne Änderung eine neue Sicherung anlegen
     * @returns {Promise<{id: number, created: boolean, secrets: boolean, files: number}>} Ergebnis
     */
    async create(panel, o = {}) {
        const m = await panel.rest('/api/backup/manifest');
        if (!m || !Array.isArray(m.files) || !m.settings || !m.serial) {
            throw new Error('Das Panel hat kein gültiges Verzeichnis geliefert');
        }
        const last = this.newest(m.serial);
        const known = new Map((last ? JSON.parse(last.files) : []).map(f => [f.path, f]));
        const files = [];
        for (const f of m.files) {
            const p = String(f.path || '');
            if (!/^\/[^\\]+$/.test(p) || p.includes('..')) {
                continue;
            }
            const old = known.get(p);
            // gleiche Größe und gleiche (echte) Uhrzeit: nicht noch einmal übertragen
            if (old && old.size === f.size && f.t > 1.7e9 && old.t === f.t && fs.existsSync(this.blob(old.sha))) {
                files.push(old);
                continue;
            }
            const data = await panel.getBuffer(`/api/files/get?fs=int&path=${encodeURIComponent(p)}`);
            if (data.length !== f.size) {
                throw new Error(`${p}: ${data.length} statt ${f.size} Byte erhalten`);
            }
            const sha = createHash('sha256').update(data).digest('hex');
            const to = this.blob(sha);
            if (!fs.existsSync(to)) {
                fs.mkdirSync(path.dirname(to), { recursive: true });
                fs.writeFileSync(`${to}.tmp`, data);
                fs.renameSync(`${to}.tmp`, to);
            }
            files.push({ path: p, size: data.length, t: f.t || 0, sha });
        }
        files.sort((a, b) => (a.path < b.path ? -1 : 1));
        const hash = createHash('sha256')
            .update(files.map(f => `${f.path} ${f.sha}`).join('\n'))
            .digest('hex');
        const settings = JSON.stringify(m.settings);
        if (last && !o.manual && last.hash === hash && this._plain(last) === settings) {
            // nichts geändert: nur die Zeiten merken, damit die nächste Prüfung schnell bleibt
            this.db.run('UPDATE backups SET files = ? WHERE id = ?', JSON.stringify(files), last.id);
            return { id: Number(last.id), created: false, secrets: !!last.secrets, files: files.length };
        }
        const r = this.db.run(
            `INSERT INTO backups (serial, board, name, version, ts, kind, secrets, hash, settings, files)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            String(m.serial),
            String(m.board || '4848s040'),
            String(m.name || ''),
            String(m.version || ''),
            Date.now(),
            o.manual ? 'manual' : 'auto',
            m.secrets ? 1 : 0,
            hash,
            this.encrypt(settings),
            JSON.stringify(files),
        );
        this.prune(String(m.serial));
        return { id: Number(r.lastInsertRowid), created: true, secrets: !!m.secrets, files: files.length };
    }

    /**
     * @param {any} row Zeile aus backups
     * @returns {string} Einstellungen als JSON, leer wenn nicht lesbar
     */
    _plain(row) {
        try {
            return this.decrypt(row.settings);
        } catch {
            return '';
        }
    }

    /**
     * @param {string} serial Seriennummer
     * @returns {any} jüngste Sicherung oder undefined
     */
    newest(serial) {
        return this.db.get('SELECT * FROM backups WHERE serial = ? ORDER BY ts DESC, id DESC LIMIT 1', serial);
    }

    /**
     * @param {number} id Nummer
     * @returns {any} Zeile
     */
    get(id) {
        const row = this.db.get('SELECT * FROM backups WHERE id = ?', Number(id) || 0);
        if (!row) {
            throw new Error('Sicherung nicht gefunden');
        }
        return row;
    }

    /**
     * Verzeichnis ohne Inhalte, neueste zuerst
     *
     * @returns {{id: number, serial: string, board: string, name: string, version: string, ts: number, kind: string, secrets: boolean, files: number, size: number}[]} Liste
     */
    list() {
        return this.db.all('SELECT * FROM backups ORDER BY ts DESC, id DESC').map(r => {
            const f = JSON.parse(r.files);
            return {
                id: r.id,
                serial: r.serial,
                board: r.board,
                name: r.name,
                version: r.version,
                ts: r.ts,
                kind: r.kind,
                secrets: !!r.secrets,
                files: f.length,
                size: f.reduce((n, x) => n + x.size, 0),
            };
        });
    }

    /** @param {number} id Nummer */
    remove(id) {
        this.db.run('DELETE FROM backups WHERE id = ?', this.get(id).id);
        this.cleanBlobs();
    }

    /**
     * Überzählige automatische Sicherungen eines Panels löschen; von Hand angelegte bleiben
     *
     * @param {string} serial Seriennummer
     */
    prune(serial) {
        this.db.run(
            `DELETE FROM backups WHERE serial = ? AND kind = 'auto' AND id NOT IN
             (SELECT id FROM backups WHERE serial = ? AND kind = 'auto' ORDER BY ts DESC, id DESC LIMIT ?)`,
            serial,
            serial,
            this.keep,
        );
        this.cleanBlobs();
    }

    /** Dateien löschen, die in keiner Sicherung mehr vorkommen */
    cleanBlobs() {
        const used = new Set();
        for (const r of this.db.all('SELECT files FROM backups')) {
            for (const f of JSON.parse(r.files)) {
                used.add(f.sha);
            }
        }
        for (const d of fs.readdirSync(this.dir)) {
            const sub = path.join(this.dir, d);
            if (!/^[0-9a-f]{2}$/.test(d)) {
                continue;
            }
            for (const f of fs.readdirSync(sub)) {
                // Dateien einer gerade laufenden Sicherung stehen noch nicht im Verzeichnis
                if (!used.has(f) && Date.now() - fs.statSync(path.join(sub, f)).mtimeMs > 600000) {
                    fs.unlinkSync(path.join(sub, f));
                }
            }
        }
    }

    /**
     * Sicherung auf ein Panel zurückspielen und es neu starten
     *
     * @param {number} id Nummer
     * @param {import('./panel').Panel} panel Ziel
     * @param {(pct: number) => void} [progress] Fortschritt
     * @returns {Promise<string[]>} Hinweise (z. B. ausgelassene Bilder)
     */
    async restore(id, panel, progress = () => undefined) {
        const row = this.get(id);
        const plain = this._plain(row);
        if (!plain) {
            throw new Error('Einstellungen der Sicherung sind nicht lesbar (anderes ioBroker-System?)');
        }
        const settings = JSON.parse(plain);
        const now = await panel.rest('/api/backup/manifest');
        const notes = [];
        const same = now.serial === row.serial;
        const sameBoard = now.board === row.board;
        let files = JSON.parse(row.files);
        for (const f of files) {
            const b = this.blob(f.sha);
            if (!fs.existsSync(b)) {
                throw new Error(`Datei ${f.path} fehlt im Datenordner`);
            }
        }
        if (!sameBoard) {
            const lay = files.find(f => f.path === '/layout.json');
            if (lay) {
                const l = JSON.parse(fs.readFileSync(this.blob(lay.sha), 'utf8'));
                const cols = Number(l.grid && l.grid.cols) || 0;
                if (now.colsMax && cols > now.colsMax) {
                    throw new Error(`Das Layout hat ${cols} Spalten, dieses Panel kann höchstens ${now.colsMax}`);
                }
            }
            // Hintergrundbilder liegen in Bildschirmgröße vor und passen nur auf das gleiche Display
            const n = files.length;
            files = files.filter(f => !f.path.endsWith('.rgb565'));
            if (files.length < n) {
                notes.push('Hintergrundbilder ausgelassen (andere Bildschirmgröße)');
            }
            HARDWARE.forEach(k => delete settings[k]);
        }
        DROP.forEach(k => delete settings[k]);
        if (!same) {
            delete settings.name;
            delete settings.hostname;
        }
        if (settings.apiKey && panel.apiKey) {
            settings.apiKey = panel.apiKey; // sonst käme der Adapter danach nicht mehr ans Panel
        }
        if (!row.secrets) {
            notes.push('Die Sicherung enthält keine Passwörter, die am Panel bleiben unverändert');
        }
        const want = new Set(files.map(f => f.path));
        for (const f of now.files) {
            if (!want.has(f.path)) {
                await panel.rest('/api/files/op', { op: 'delete', fs: 'int', path: f.path });
            }
        }
        const have = new Map(now.files.map(f => [f.path, f]));
        let done = 0;
        for (const f of files) {
            const cur = have.get(f.path);
            if (!(same && cur && cur.size === f.size && cur.t === f.t && f.t > 1.7e9)) {
                const cut = f.path.lastIndexOf('/');
                await panel.postFile(
                    `/api/files/upload?fs=int&path=${encodeURIComponent(f.path.slice(0, cut) || '/')}`,
                    f.path.slice(cut + 1),
                    fs.readFileSync(this.blob(f.sha)),
                );
            }
            progress(Math.round((++done * 90) / (files.length + 1)));
        }
        await panel.rest('/api/settings', settings);
        await panel.rest('/api/restart', {}).catch(() => undefined);
        progress(100);
        return notes;
    }
}

module.exports = { Backups };
