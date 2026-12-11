'use strict';

/**
 * Verbindung zu einem Wandpanel:
 *   - WebSocket (Port 81): Anmeldung als Adapter, Werte, Bedienungen, Zustand
 *   - REST (Port 80): Systemwerte, Neustart, Firmware-Update
 * Verbindet sich nach Abbrüchen selbst neu (5 s, dann langsam bis 60 s).
 */

const { EventEmitter } = require('node:events');
const WebSocket = require('ws');

/** Ein Wandpanel: WebSocket-Verbindung mit Neuverbindung plus REST-Aufrufe */
class Panel extends EventEmitter {
    /**
     * @param {object} opts Optionen
     * @param {string} opts.host IP oder Hostname, optional mit :Port (HTTP)
     * @param {string} [opts.apiKey] API-Schlüssel des Panels
     * @param {number} [opts.timeout] Zeitlimit für REST in s
     * @param {(h: string) => Promise<string>} [opts.resolve] löst name.local auf
     * @param {number} [opts.wsPort] WebSocket-Port (Vorgabe 81)
     */
    constructor(opts) {
        super();
        this.host = String(opts.host || '').trim();
        this.apiKey = opts.apiKey || '';
        this.timeout = (opts.timeout || 5) * 1000;
        this.resolve = opts.resolve || (async h => h);
        this.wsPort = opts.wsPort || 81;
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
            ws.send(JSON.stringify({ t: 'hello', role: 'adapter', key: this.apiKey }));
            // Herzschlag: das Panel antwortet auf Ping, sonst gilt die Verbindung als tot
            this.pingTimer = setInterval(() => {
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

    /** @param {Record<string,string>} v Werte */
    sendVals(v) {
        return this.send({ t: 'vals', v });
    }

    /**
     * @param {string} id ioBroker-ID
     * @param {string} val Wert als Text
     */
    sendVal(id, val) {
        return this.send({ t: 'val', id, val });
    }

    /**
     * REST-Aufruf
     *
     * @param {string} path z.B. /api/status
     * @param {object} [body] JSON (dann POST)
     * @returns {Promise<any>} Antwort
     */
    async rest(path, body) {
        const hostPort = this.addr || (await this.resolve(this.host));
        /** @type {Record<string,string>} */
        const headers = {};
        if (this.apiKey) {
            headers['X-API-Key'] = this.apiKey;
        }
        if (body !== undefined) {
            headers['Content-Type'] = 'application/json';
        }
        const r = await fetch(`http://${hostPort}${path}`, {
            method: body !== undefined ? 'POST' : 'GET',
            headers,
            body: body !== undefined ? JSON.stringify(body) : undefined,
            signal: AbortSignal.timeout(this.timeout),
        });
        const text = await r.text();
        let data;
        try {
            data = JSON.parse(text);
        } catch {
            data = text;
        }
        if (!r.ok) {
            const msg =
                r.status === 401
                    ? 'Anmeldung abgelehnt – API-Schlüssel prüfen'
                    : (data && data.error) || `HTTP ${r.status}`;
            throw new Error(msg);
        }
        return data;
    }
}

module.exports = { Panel };
