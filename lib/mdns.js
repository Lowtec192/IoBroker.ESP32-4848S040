'use strict';

/**
 * mDNS: Geräte im Netz finden und Namen wie "wandpanel-a1b2c3.local" aufloesen.
 * Wandpanel: _http._tcp mit TXT device=wandpanel, version=<fw>, ws=<port> und name=<Anzeigename>.
 * Statusdisplay: _http._tcp mit TXT device=statusdisplay, version=<fw>, ab 3.35 ws=81.
 */

const dns = require('node:dns');
const net = require('node:net');

/**
 * @param {Buffer[]|Buffer|string|undefined} data TXT-Daten
 * @returns {Record<string, string>} Schluessel/Wert
 */
function parseTxt(data) {
    /** @type {Record<string, string>} */
    const out = {};
    const list = Array.isArray(data) ? data : data ? [data] : [];
    for (const b of list) {
        const s = Buffer.isBuffer(b) ? b.toString('utf8') : String(b);
        const i = s.indexOf('=');
        if (i > 0) {
            out[s.slice(0, i).toLowerCase()] = s.slice(i + 1);
        }
    }
    return out;
}

/**
 * Panels suchen.
 *
 * @param {number} [ms] Suchdauer
 * @param {any} [mdnsFactory] fuer Tests: Ersatz fuer require('multicast-dns')
 * @returns {Promise<Array<{name: string, host: string, ip: string, version: string, device: string}>>} gefundene Panels
 */
function discover(ms = 2500, mdnsFactory) {
    return new Promise(resolve => {
        let m;
        try {
            m = (mdnsFactory || require('multicast-dns'))();
        } catch {
            resolve([]);
            return;
        }
        /** @type {Map<string, {txt?: Record<string,string>, target?: string}>} Dienstinstanzen */
        const inst = new Map();
        /** Hostname -> IPv4 */
        /** @type {Map<string, string>} Hostname -> IPv4 */
        const addr = new Map();
        const onResponse = res => {
            const all = [...(res.answers || []), ...(res.additionals || [])];
            for (const r of all) {
                const name = String(r.name || '').toLowerCase();
                if (r.type === 'PTR' && name === '_http._tcp.local') {
                    const n = String(r.data).toLowerCase();
                    if (!inst.has(n)) {
                        inst.set(n, {});
                    }
                } else if (r.type === 'TXT') {
                    const e = inst.get(name) || {};
                    e.txt = { ...(e.txt || {}), ...parseTxt(r.data) };
                    inst.set(name, e);
                } else if (r.type === 'SRV') {
                    const e = inst.get(name) || {};
                    e.target = String((r.data && r.data.target) || '').toLowerCase();
                    inst.set(name, e);
                } else if (r.type === 'A') {
                    addr.set(name, String(r.data));
                }
            }
        };
        m.on('response', onResponse);
        m.on('error', () => undefined);
        try {
            m.query({ questions: [{ name: '_http._tcp.local', type: 'PTR' }] });
            // zweiter Versuch: manche Antworten gehen beim ersten Mal verloren
            setTimeout(() => {
                try {
                    m.query({ questions: [{ name: '_http._tcp.local', type: 'PTR' }] });
                } catch {
                    // egal
                }
            }, ms / 3);
        } catch {
            // Netzwerk ohne Multicast
        }
        setTimeout(() => {
            try {
                m.destroy();
            } catch {
                // egal
            }
            /** @type {Array<{name: string, host: string, ip: string, version: string, device: string}>} */
            const found = [];
            for (const [name, e] of inst) {
                const txt = e.txt || {};
                const target = e.target || '';
                const device =
                    txt.device === 'wandpanel' || txt.device === 'statusdisplay'
                        ? txt.device
                        : /^wandpanel/.test(target)
                          ? 'wandpanel'
                          : '';
                if (!device) {
                    continue;
                }
                const ip = addr.get(target) || '';
                const host = target.replace(/\.local$/, '');
                if (!ip && !host) {
                    continue;
                }
                if (found.some(f => (ip && f.ip === ip) || (host && f.host === host))) {
                    continue;
                }
                found.push({
                    name: txt.name || name.replace(/\._http\._tcp\.local$/, ''),
                    host,
                    ip,
                    version: txt.version || '',
                    device,
                });
            }
            found.sort((a, b) => a.host.localeCompare(b.host));
            resolve(found);
        }, ms);
    });
}

/**
 * Einen Namen per mDNS (A-Record) aufloesen.
 *
 * @param {string} name z.B. wandpanel-a1b2c3.local
 * @param {number} [ms] Zeitlimit
 * @param {any} [mdnsFactory] fuer Tests
 * @returns {Promise<string>} IPv4 oder ''
 */
function queryA(name, ms = 2000, mdnsFactory) {
    return new Promise(resolve => {
        let m;
        try {
            m = (mdnsFactory || require('multicast-dns'))();
        } catch {
            resolve('');
            return;
        }
        const want = name.toLowerCase();
        let done = false;
        const finish = ip => {
            if (done) {
                return;
            }
            done = true;
            clearTimeout(t);
            try {
                m.destroy();
            } catch {
                // egal
            }
            resolve(ip);
        };
        const t = setTimeout(() => finish(''), ms);
        m.on('response', res => {
            for (const r of [...(res.answers || []), ...(res.additionals || [])]) {
                if (r.type === 'A' && String(r.name).toLowerCase() === want) {
                    finish(String(r.data));
                    return;
                }
            }
        });
        m.on('error', () => undefined);
        try {
            m.query({ questions: [{ name: want, type: 'A' }] });
        } catch {
            finish('');
        }
    });
}

/**
 * Liefert eine Funktion, die Hostnamen aufloest und das Ergebnis eine Weile
 * merkt. IP-Adressen gehen unveraendert durch; "name.local" klappt auch ohne
 * Avahi/nss-mdns auf dem ioBroker-Rechner.
 *
 * @param {{ttl?: number, lookup?: (h: string) => Promise<string>, mdns?: (h: string) => Promise<string>}} [opts] Optionen
 * @returns {(hostPort: string) => Promise<string>} Aufloeser
 */
function makeResolver(opts = {}) {
    const ttl = opts.ttl || 5 * 60 * 1000;
    const lookup =
        opts.lookup ||
        (h =>
            dns.promises
                .lookup(h, { family: 4 })
                .then(r => r.address)
                .catch(() => ''));
    const mdns = opts.mdns || (h => queryA(h));
    /** @type {Map<string, {ip: string, t: number}>} */
    const cache = new Map();
    const fn = async hostPort => {
        const m = /^\[?([^\]]+?)\]?(?::(\d+))?$/.exec(hostPort);
        const host = m ? m[1] : hostPort;
        const port = m && m[2] ? `:${m[2]}` : '';
        if (net.isIP(host) || !/\.local$/i.test(host)) {
            return hostPort; // IP oder normaler DNS-Name: fetch macht den Rest
        }
        const c = cache.get(host);
        if (c && Date.now() - c.t < ttl) {
            return c.ip + port;
        }
        let ip = await lookup(host);
        if (!ip) {
            ip = await mdns(host);
        }
        if (!ip) {
            if (c) {
                return c.ip + port; // alte Adresse weiter versuchen
            }
            const err = /** @type {any} */ (
                new Error(`${host} per mDNS nicht gefunden - besser die IP-Adresse eintragen`)
            );
            err.code = 'MDNS';
            throw err;
        }
        cache.set(host, { ip, t: Date.now() });
        return ip + port;
    };
    fn.forget = () => cache.clear();
    return fn;
}

module.exports = { discover, queryA, makeResolver, parseTxt };
