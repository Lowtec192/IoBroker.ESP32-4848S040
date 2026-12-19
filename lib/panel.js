'use strict';

/**
 * Verbindung zu einem Gerät (Wandpanel oder Statusdisplay):
 *   - WebSocket (Port 81): Anmeldung als Adapter, Werte, Bedienungen, Zustand
 *   - REST (Port 80): Systemwerte, Befehle, Neustart, Firmware-Update
 * Verbindet sich nach Abbrüchen selbst neu (5 s, dann langsam bis 60 s).
 */

const { EventEmitter } = require('node:events');
const WebSocket = require('ws');
const { shorten } = require('./convert');

/** Das Panel nimmt WebSocket-Nachrichten bis 15 kB an */
const VALS_MAX = 12000;

/** Ein Wandpanel: WebSocket-Verbindung mit Neuverbindung plus REST-Aufrufe */
class Panel extends EventEmitter {
    /**
     * @param {object} opts Optionen
     * @param {string} opts.host IP oder Hostname, optional mit :Port (HTTP)
     * @param {string} [opts.apiKey] API-Schlüssel des Panels
     * @param {number} [opts.timeout] Zeitlimit für REST in s
     * @param {(h: string) => Promise<string>} [opts.resolve] löst name.local auf
     * @param {number} [opts.wsPort] WebSocket-Port (Vorgabe 81)
     * @param {string} [opts.user] Benutzer (Statusdisplay: statt API-Schlüssel)
     * @param {string} [opts.pass] Passwort dazu
     */
    constructor(opts) {
        super();
        this.host = String(opts.host || '').trim();
        this.apiKey = opts.apiKey || '';
        this.timeout = (opts.timeout || 5) * 1000;
        this.resolve = opts.resolve || (async h => h);
        this.wsPort = opts.wsPort || 81;
        /** @type {Promise<any>} */
        this._restChain = Promise.resolve();
        this.user = opts.user || '';
        this.pass = opts.pass || '';
        /** @type {WebSocket|null} */
        this.ws = null;
        this.connected = false;
        this.stopped = false;
        this.retry = 5000;
        /** @type {NodeJS.Timeout|null} */
        this.retryTimer = null;
        /** @type {NodeJS.Timeout|null} */
        this.pingTimer = null;
        this.alive = false;
        /** läuft gerade eine lange Übertragung (z. B. Firmware)? Dann antwortet das Gerät nicht auf Ping */
        this.busy = 0;
        /** @type {any} */
        this.info = null;
        this.addr = '';
    }

    /** Verbindung aufbauen (kehrt sofort zurück) */
    start() {
        this.stopped = false;
        this._connect().catch(() => undefined);
    }

    /** Verbindung beenden, nicht neu verbinden */
    stop() {
        this.stopped = true;
        if (this.retryTimer) {
            clearTimeout(this.retryTimer);
        }
        if (this.pingTimer) {
            clearInterval(this.pingTimer);
        }
        this.retryTimer = this.pingTimer = null;
        if (this.ws) {
            try {
                this.ws.terminate();
            } catch {
                // egal
            }
        }
        this.ws = null;
        this._setConnected(false);
    }

    /**
     * Verbindungszustand setzen und melden
     *
     * @param {boolean} c verbunden
     */
    _setConnected(c) {
        if (c === this.connected) {
            return;
        }
        this.connected = c;
        this.emit(c ? 'connected' : 'disconnected');
    }

    /** Neuen Verbindungsversuch planen (wachsende Pause) */
    _schedule() {
        if (this.stopped || this.retryTimer) {
            return;
        }
        this.retryTimer = setTimeout(() => {
            this.retryTimer = null;
            this._connect().catch(() => undefined);
        }, this.retry);
        this.retry = Math.min(60000, Math.round(this.retry * 1.5));
    }

    /** WebSocket aufbauen und anmelden */
    async _connect() {
        if (this.stopped) {
            return;
        }
        let hostPort;
        try {
            hostPort = await this.resolve(this.host);
        } catch (e) {
            this.emit('error', e);
            this._schedule();
            return;
        }
        // eingetragener HTTP-Port wird für den WebSocket durch 81 ersetzt
        const h = hostPort.replace(/:\d+$/, '');
        this.addr = hostPort;
        const ws = new WebSocket(`ws://${h}:${this.wsPort}/`, { handshakeTimeout: this.timeout });
        this.ws = ws;
        ws.on('open', () => {
            this.alive = true;
            /** @type {Record<string,string>} */
            const hello = { t: 'hello', role: 'adapter', key: this.apiKey };
            if (this.user) {
                hello.user = this.user;
                hello.pass = this.pass;
            }
            ws.send(JSON.stringify(hello));
            // Herzschlag: das Panel antwortet auf Ping, sonst gilt die Verbindung als tot
            this.pingTimer = setInterval(() => {
                if (this.busy) {
                    this.alive = true;
                    return;
                }
                if (!this.alive) {
                    ws.terminate();
                    return;
                }
                this.alive = false;
                try {
                    ws.ping();
                } catch {
                    // egal
                }
            }, 20000);
        });
        ws.on('pong', () => (this.alive = true));
        ws.on('message', data => {
            this.alive = true;
            let m;
            try {
                m = JSON.parse(String(data));
            } catch {
                return;
            }
            this._handle(m);
        });
        ws.on('error', e => {
            this.emit('error', e);
        });
        ws.on('close', () => {
            if (this.pingTimer) {
                clearInterval(this.pingTimer);
            }
            this.pingTimer = null;
            if (this.ws === ws) {
                this.ws = null;
            }
            this._setConnected(false);
            this._schedule();
        });
    }

    /**
     * Nachricht vom Panel verteilen
     *
     * @param {any} m Nachricht
     */
    _handle(m) {
        switch (m.t) {
            case 'info':
                this.info = m;
                this.retry = 5000;
                this._setConnected(true);
                this.emit('info', m);
                break;
            case 'ids':
                this.emit('ids', m);
                break;
            case 'set':
                this.emit('set', String(m.id || ''), m.val === undefined || m.val === null ? '' : String(m.val));
                break;
            case 'page':
                this.emit('page', Number(m.page) || 0);
                break;
            case 'st':
                this.emit('status', m);
                break;
            case 'palm':
                this.emit('palm');
                break;
            case 'objq':
                this.emit('objq', m);
                break;
            case 'poke':
                this.emit('poke');
                break;
            case 'histq': // Verlauf für ein Diagramm
            case 'slideq': // nächstes Bild der Diashow
            case 'imgq': // Bild für eine Kachel
            case 'bak': // Einstellungen oder Dateien geändert
            case 'bakrestore': // angebotene Sicherung am Panel bestätigt
            case 'ev': // Ereignisse
            case 'fwq': // Firmware holen
            case 'fwcheck': // auf GitHub nachsehen
            case 'picsave': // aktuelles picsum-Bild in die Diashow
            case 'iobq': // Anfrage aus der Web-Oberfläche des Panels
                this.emit(m.t, m);
                break;
            case 'error':
                this.emit('error', new Error(m.msg || 'Fehler vom Panel'));
                break;
            default:
                break;
        }
    }

    /**
     * Nachricht per WebSocket schicken
     *
     * @param {object} o Nachricht
     * @returns {boolean} gesendet
     */
    send(o) {
        if (!this.ws || !this.connected || this.ws.readyState !== WebSocket.OPEN) {
            return false;
        }
        this.ws.send(JSON.stringify(o));
        return true;
    }

    /**
     * Mehrere Werte auf einmal, bei vielen in Päckchen: Das Panel nimmt Nachrichten nur bis 15 kB an
     *
     * @param {Record<string,string>} v Werte
     * @returns {boolean} gesendet
     */
    sendVals(v) {
        let part = {},
            size = 0,
            ok = true;
        for (const [id, val] of Object.entries(v)) {
            const s = shorten(val);
            const n = Buffer.byteLength(JSON.stringify(id)) + Buffer.byteLength(JSON.stringify(s)) + 2;
            if (size && size + n > VALS_MAX) {
                ok = this.send({ t: 'vals', v: part }) && ok;
                part = {};
                size = 0;
            }
            part[id] = s;
            size += n;
        }
        return this.send({ t: 'vals', v: part }) && ok;
    }

    /**
     * @param {string} id ioBroker-ID
     * @param {string} val Wert als Text
     */
    sendVal(id, val) {
        return this.send({ t: 'val', id, val: shorten(val) });
    }

    /**
     * REST-Aufruf
     *
     * @param {string} path z.B. /api/status
     * @param {object} [body] JSON (dann POST)
     * @returns {Promise<any>} Antwort
     */
    rest(path, body) {
        return this._queue(() => this._rest(path, body));
    }

    /**
     * Datei vom Gerät holen
     *
     * @param {string} path Pfad mit Abfrageteil
     * @param {number} [timeout] Zeitlimit in ms
     * @returns {Promise<Buffer>} Inhalt
     */
    getBuffer(path, timeout) {
        return this._queue(async () => {
            const r = await this._fetch(path, {}, timeout || 30000);
            if (!r.ok) {
                await this._check(r, path, await r.text());
            }
            return Buffer.from(await r.arrayBuffer());
        });
    }

    /**
     * Rohe Daten schicken (POST, application/octet-stream)
     *
     * @param {string} path Pfad
     * @param {Buffer} data Inhalt
     * @param {number} [timeout] Zeitlimit in ms
     * @returns {Promise<any>} Antwort
     */
    postBuffer(path, data, timeout) {
        return this._queue(async () => {
            const r = await this._fetch(
                path,
                {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/octet-stream' },
                    body: new Uint8Array(data),
                },
                timeout || 20000,
            );
            return this._check(r, path, await r.text());
        });
    }

    /**
     * Datei wie aus einem Formular hochladen (multipart)
     *
     * @param {string} path Pfad
     * @param {string} name Dateiname
     * @param {Buffer} data Inhalt
     * @param {number} [timeout] Zeitlimit in ms
     * @returns {Promise<any>} Antwort
     */
    postFile(path, name, data, timeout) {
        return this._queue(async () => {
            const form = new FormData();
            form.append('file', new Blob([new Uint8Array(data)]), name);
            this.busy++;
            try {
                const r = await this._fetch(
                    path,
                    { method: 'POST', headers: { 'X-File-Size': String(data.length) }, body: form },
                    timeout || 60000,
                );
                return await this._check(r, path, await r.text());
            } finally {
                this.busy--;
            }
        });
    }

    /**
     * nacheinander: der Webserver der Geräte bearbeitet ohnehin nur eine Anfrage zur Zeit
     *
     * @template T
     * @param {() => Promise<T>} fn Aufruf
     * @returns {Promise<T>} Ergebnis
     */
    _queue(fn) {
        const run = this._restChain.then(fn);
        this._restChain = run.catch(() => undefined);
        return run;
    }

    /**
     * @param {string} path Pfad
     * @param {object} [body] JSON (dann POST)
     * @returns {Promise<any>} Antwort
     */
    async _rest(path, body) {
        const r = await this._fetch(
            path,
            body === undefined
                ? {}
                : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
            this.timeout,
        );
        return this._check(r, path, await r.text());
    }

    /**
     * Anfrage mit Anmeldung und verständlichen Fehlern
     *
     * @param {string} path Pfad
     * @param {any} init Angaben für fetch
     * @param {number} timeout Zeitlimit in ms
     * @returns {Promise<Response>} Antwort
     */
    async _fetch(path, init, timeout) {
        const hostPort = this.addr || (await this.resolve(this.host));
        /** @type {Record<string,string>} */
        const headers = { ...(init.headers || {}) };
        if (this.apiKey) {
            headers['X-API-Key'] = this.apiKey;
        }
        if (this.user || this.pass) {
            headers.Authorization = `Basic ${Buffer.from(`${this.user}:${this.pass}`).toString('base64')}`;
        }
        try {
            return await fetch(`http://${hostPort}${path}`, {
                ...init,
                headers,
                signal: AbortSignal.timeout(timeout),
            });
        } catch (e) {
            const err = /** @type {any} */ (e);
            if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
                throw new Error(`keine Antwort nach ${Math.round(timeout / 1000)} s`);
            }
            const cause = err && err.cause;
            throw new Error(`nicht erreichbar (${(cause && cause.message) || (err && err.message) || String(e)})`);
        }
    }

    /**
     * Antwort auswerten
     *
     * @param {Response} r Antwort
     * @param {string} path Pfad (für die Meldung)
     * @param {string} text Inhalt
     * @returns {any} JSON oder Text
     */
    _check(r, path, text) {
        let data;
        try {
            data = JSON.parse(text);
        } catch {
            data = text;
        }
        if (r.status === 401 || r.status === 403) {
            throw new Error('Anmeldung abgelehnt – API-Schlüssel bzw. Benutzer/Passwort prüfen');
        }
        if (r.status === 404) {
            throw new Error(`${path.replace(/\?.*/, '')} gibt es auf dem Gerät nicht – Firmware zu alt?`);
        }
        if (!r.ok || (data && typeof data === 'object' && data.ok === false)) {
            throw new Error(String((data && (data.error || data.msg)) || `HTTP ${r.status}`));
        }
        return data;
    }
}

module.exports = { Panel };
