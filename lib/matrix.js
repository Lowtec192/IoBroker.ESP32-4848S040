'use strict';

/*
 * Matrix-Sync („digitaler Regen“), Protokoll Version 1 – siehe docs/matrix-sync.md
 *
 * Der Adapter rechnet keinen Regen, er sendet nur start/stop per UDP und
 * hört mit, was die Geräte senden (start, stop, hello).
 */

const dgram = require('dgram');
const crypto = require('crypto');
const { EventEmitter } = require('events');

const GROUP = '239.255.77.1';
const PORT = 7701;

/** @param {number} x Zahl */
function mxMix(x) {
    x >>>= 0;
    x ^= x >>> 16;
    x = Math.imul(x, 0x7feb352d);
    x ^= x >>> 15;
    x = Math.imul(x, 0x846ca68b);
    x ^= x >>> 16;
    return x >>> 0;
}

/**
 * Hash aus dem Protokoll (gleiche Werte wie in C)
 *
 * @param {number} seed Zufallszahl des Durchlaufs
 * @param {number} c Spalte
 * @param {number} n Zeitfenster
 * @param {number} j Wert-Nummer
 */
function mxHash(seed, c, n, j) {
    let h = mxMix((seed ^ 0x9e3779b9) >>> 0);
    h = mxMix(h ^ c);
    h = mxMix(h ^ n);
    return mxMix(h ^ j);
}

/**
 * Parameter für einen Start prüfen und auf die erlaubten Bereiche begrenzen
 *
 * @param {any} p Werte (dur, spd, dens, col, txt)
 */
function cleanParams(p) {
    const num = (v, d, lo, hi) => {
        const n = Math.round(Number(v));
        return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : d;
    };
    let col = String((p && p.col) || '#00ff41').trim();
    if (/^[0-9a-f]{6}$/i.test(col)) {
        col = `#${col}`;
    }
    if (!/^#[0-9a-f]{6}$/i.test(col)) {
        col = '#00ff41';
    }
    // Text: höchstens 32 Byte UTF-8, ohne ein Zeichen zu zerschneiden
    let txt = String((p && p.txt) || '');
    while (Buffer.byteLength(txt, 'utf8') > 32) {
        txt = Array.from(txt).slice(0, -1).join('');
    }
    // Gruppe: "*" = alle Geräte, sonst ein Name wie "rack" (Statusdisplays im Verbund)
    let grp = String((p && p.grp) || '*').trim();
    if (!/^(\*|[A-Za-z0-9_-]{1,16})$/.test(grp)) {
        grp = '*';
    }
    return {
        dur: num(p && p.dur, 60, 0, 86400),
        spd: num(p && p.spd, 100, 25, 400),
        dens: num(p && p.dens, 60, 1, 100),
        col: col.toLowerCase(),
        txt,
        grp,
    };
}

/** UDP-Anbindung: start/stop senden, Pakete der Geräte melden (Ereignisse start, stop, peers, warn) */
class MatrixSync extends EventEmitter {
    /**
     * @param {object} o Optionen
     * @param {string} [o.address] Ziel: leer = Multicast-Gruppe (oder Broadcast), sonst diese Adresse (z. B. für Tests)
     * @param {number} [o.port] UDP-Port (Standard 7701)
     * @param {boolean} [o.broadcast] an 255.255.255.255 statt an die Multicast-Gruppe senden
     * @param {string} [o.net] Netzname (leer = nur Pakete ohne Netznamen)
     * @param {string} [o.src] eigener Name in hello/start
     * @param {string} [o.ver] Version für hello
     * @param {number} [o.helloMs] Abstand der hello-Pakete
     * @param {number} [o.repeatMs] Abstand der Wiederholungen (Standard 150)
     */
    constructor(o = {}) {
        super();
        this.port = Number(o.port) || PORT;
        this.address = String(o.address || '').trim();
        this.broadcast = !!o.broadcast;
        this.net = String(o.net || '').trim();
        this.src = o.src || 'iobroker';
        this.ver = o.ver || '';
        this.helloMs = o.helloMs || 60000;
        this.repeatMs = o.repeatMs || 150;
        /** @type {dgram.Socket|null} */
        this.sock = null;
        /** @type {string[]} zuletzt gesehene Pakete (cmd:id) */
        this.seen = [];
        /** @type {Map<string, any>} Teilnehmer aus hello */
        this.peers = new Map();
        /** @type {Set<NodeJS.Timeout>} */
        this.timers = new Set();
        this.multicast = false;
    }

    /**
     * Socket öffnen
     *
     * @returns {Promise<void>} erfüllt nach bind()
     */
    start() {
        return new Promise((resolve, reject) => {
            const s = dgram.createSocket({ type: 'udp4', reuseAddr: true });
            this.sock = s;
            let bound = false;
            s.on('error', e => {
                if (!bound) {
                    reject(e);
                } else {
                    this.emit('error', e);
                }
            });
            s.on('message', (buf, rinfo) => this.receive(buf, rinfo));
            s.bind(this.port, () => {
                bound = true;
                try {
                    s.setBroadcast(true);
                } catch {
                    // egal
                }
                if (!this.address) {
                    try {
                        s.addMembership(GROUP);
                        s.setMulticastLoopback(true);
                        s.setMulticastTTL(2);
                        this.multicast = true;
                    } catch (e) {
                        this.emit(
                            'warn',
                            `Multicast-Gruppe ${GROUP} nicht verfügbar (${e.message}) – nur Broadcast/Unicast`,
                        );
                    }
                }
                this.hello();
                const t = setInterval(() => this.hello(), this.helloMs);
                this.timers.add(t);
                resolve();
            });
        });
    }

    /** Socket schließen, Wiederholungen abbrechen */
    stop() {
        for (const t of this.timers) {
            clearTimeout(t);
            clearInterval(t);
        }
        this.timers.clear();
        if (this.sock) {
            try {
                this.sock.close();
            } catch {
                // schon zu
            }
            this.sock = null;
        }
    }

    /** Zieladresse der Pakete */
    target() {
        if (this.address) {
            return this.address;
        }
        return this.broadcast ? '255.255.255.255' : GROUP;
    }

    /** @param {any} o Paket */
    sendRaw(o) {
        if (!this.sock) {
            return;
        }
        const b = Buffer.from(JSON.stringify(o));
        if (b.length > 512) {
            this.emit('warn', 'Paket zu groß, nicht gesendet');
            return;
        }
        this.sock.send(b, this.port, this.target(), e => e && this.emit('warn', `Senden fehlgeschlagen: ${e.message}`));
    }

    /** @param {any} o Paket, wird 3x gesendet (0, 150, 300 ms) */
    sendRepeated(o) {
        for (let i = 0; i < 3; i++) {
            if (!i) {
                this.sendRaw(o);
                continue;
            }
            const t = setTimeout(() => {
                this.timers.delete(t);
                this.sendRaw(o);
            }, i * this.repeatMs);
            this.timers.add(t);
        }
    }

    /** @param {string} cmd Befehl */
    base(cmd) {
        /** @type {any} */
        const o = { p: 'mx', v: 1, cmd };
        if (this.net) {
            o.net = this.net;
        }
        return o;
    }

    /** Teilnehmer-Meldung senden */
    hello() {
        this.sendRaw({ ...this.base('hello'), src: this.src, kind: 'iobroker', grp: '*', ver: this.ver });
    }

    /**
     * Start senden
     *
     * @param {any} params dur, spd, dens, col, txt
     * @returns {any} gesendetes Paket
     */
    sendStart(params) {
        const p = cleanParams(params);
        const o = {
            ...this.base('start'),
            id: crypto.randomBytes(4).toString('hex'),
            t0: Date.now() + 500,
            dur: p.dur,
            seed: crypto.randomBytes(4).readUInt32BE(0),
            spd: p.spd,
            dens: p.dens,
            col: p.col,
            txt: p.txt,
            grp: p.grp,
            src: this.src,
        };
        this.markSeen(`start:${o.id}`); // eigenes Echo nicht noch einmal melden
        this.sendRepeated(o);
        return o;
    }

    /**
     * Stopp senden
     *
     * @param {string} [id] Durchlauf, Standard "*" (alle)
     * @param {number} [fade] Ausblenden in ms
     */
    sendStop(id = '*', fade = 1000) {
        const o = { ...this.base('stop'), id: id || '*', fade: Math.max(0, Math.round(Number(fade) || 0)) };
        this.markSeen(`stop:${o.id}`);
        this.sendRepeated(o);
        return o;
    }

    /**
     * @param {string} key cmd:id
     * @returns {boolean} schon gesehen
     */
    markSeen(key) {
        if (this.seen.includes(key)) {
            return true;
        }
        this.seen.push(key);
        if (this.seen.length > 16) {
            this.seen.shift();
        }
        return false;
    }

    /**
     * @param {Buffer} buf Daten
     * @param {dgram.RemoteInfo} rinfo Absender
     */
    receive(buf, rinfo) {
        if (buf.length > 512) {
            return;
        }
        let o;
        try {
            o = JSON.parse(buf.toString('utf8'));
        } catch {
            return;
        }
        if (!o || typeof o !== 'object' || o.p !== 'mx' || o.v !== 1) {
            return;
        }
        if (String(o.net || '') !== this.net) {
            return;
        }
        switch (o.cmd) {
            case 'hello':
                if (o.src && o.src !== this.src) {
                    this.peers.set(String(o.src), {
                        src: String(o.src),
                        kind: String(o.kind || ''),
                        grp: String(o.grp || ''),
                        ver: String(o.ver || ''),
                        ip: rinfo.address,
                        seen: Date.now(),
                    });
                    this.emit('peers', this.peerList());
                }
                break;
            case 'start':
            case 'stop':
                if (!o.id || this.markSeen(`${o.cmd}:${o.id}`)) {
                    return;
                }
                this.emit(o.cmd, o, rinfo);
                break;
            default:
            // beat und Unbekanntes: nichts zu tun
        }
    }

    /** Teilnehmer der letzten 3 Minuten */
    peerList() {
        const now = Date.now();
        for (const [k, p] of this.peers) {
            if (now - p.seen > 180000) {
                this.peers.delete(k);
            }
        }
        return [...this.peers.values()].sort((a, b) => a.src.localeCompare(b.src));
    }
}

module.exports = { MatrixSync, mxHash, mxMix, cleanParams, GROUP, PORT };
