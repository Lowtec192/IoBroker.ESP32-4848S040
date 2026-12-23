'use strict';

/**
 * Zeitpläne der Wandpanels (ab Panel-Firmware 0.26.0).
 *
 * Eingerichtet werden sie am Panel oder in dessen Weboberfläche und stehen im Layout an der Kachel:
 *   tile.sched = {"sid":"a1b2c3","on":true,"edit":true,"rules":[
 *     {"d":31,"k":"t","t":"06:30","a":"on"},       d: Wochentage, Bit 0 = Mo … Bit 6 = So
 *     {"d":127,"k":"ss","o":-15,"a":"off"}]}        k: t = Uhrzeit, sr/ss = Sonnenauf-/-untergang, o: Versatz in Minuten
 *   a: "on", "off", "trig", "up", "down", Zahl oder "#rrggbb" (je nach Kacheltyp)
 *
 * Ausgeführt werden sie hier im Adapter: Er schaltet auch, wenn das Panel aus ist (das Layout wird
 * dafür zwischengespeichert), und jeder Schaltbefehl des Panels läuft ohnehin über den Adapter.
 * Die nächsten Schaltzeiten gehen ans Panel: {"t":"sched","n":{"<sid>":{"ts":s,"a":..,"r":i}},"note":".."}
 */

const RAD = Math.PI / 180;
const DAY_MS = 86400000;
const J1970 = 2440588;
const J2000 = 2451545;
const E = RAD * 23.4397;

/**
 * Sonnenauf- und -untergang (Verfahren wie suncalc, Höhe -0,833°)
 *
 * @param {Date} date ein Zeitpunkt am gewünschten Tag (am besten Mittag Ortszeit)
 * @param {number} lat Breite
 * @param {number} lon Länge
 * @returns {{sr: number, ss: number}} ms seit 1970, NaN bei Polartag/-nacht
 */
function sunTimes(date, lat, lon) {
    const lw = RAD * -lon;
    const phi = RAD * lat;
    const d = date.valueOf() / DAY_MS - 0.5 + J1970 - J2000;
    const J0 = 0.0009;
    const n = Math.round(d - J0 - lw / (2 * Math.PI));
    const ds = J0 + lw / (2 * Math.PI) + n;
    const M = RAD * (357.5291 + 0.98560028 * ds);
    const C = RAD * (1.9148 * Math.sin(M) + 0.02 * Math.sin(2 * M) + 0.0003 * Math.sin(3 * M));
    const L = M + C + RAD * 102.9372 + Math.PI;
    const dec = Math.asin(Math.sin(E) * Math.sin(L));
    const jNoon = J2000 + ds + 0.0053 * Math.sin(M) - 0.0069 * Math.sin(2 * L);
    const h0 = -0.833 * RAD;
    const w = Math.acos((Math.sin(h0) - Math.sin(phi) * Math.sin(dec)) / (Math.cos(phi) * Math.cos(dec)));
    const a = J0 + (w + lw) / (2 * Math.PI) + n;
    const jSet = J2000 + a + 0.0053 * Math.sin(M) - 0.0069 * Math.sin(2 * L);
    const jRise = jNoon - (jSet - jNoon);
    const toMs = j => (j + 0.5 - J1970) * DAY_MS;
    return { sr: toMs(jRise), ss: toMs(jSet) };
}

const TYPES = new Set(['switch', 'button', 'scene', 'slider', 'shutter', 'thermostat', 'wheel']);

/**
 * Pläne aus einem Layout holen
 *
 * @param {any} layout Layout des Panels (/api/layout)
 * @returns {any[]} [{sid, label, page, type, on, rules, tile}]
 */
function extract(layout) {
    const out = [];
    const seen = new Set();
    const pages = (layout && layout.pages) || [];
    const scan = (tiles, page) => {
        for (const t of tiles || []) {
            const s = t && t.sched;
            if (!s || !TYPES.has(t.type) || !Array.isArray(s.rules) || !s.rules.length || !s.sid || seen.has(s.sid)) {
                continue;
            }
            seen.add(s.sid);
            const tile = { ...t };
            delete tile.sched;
            out.push({
                sid: String(s.sid),
                label: String(t.label || t.type),
                page,
                type: t.type,
                on: s.on !== false,
                rules: s.rules.filter(r => r && r.a !== undefined && r.a !== null).slice(0, 8),
                tile,
            });
        }
    };
    pages.forEach((p, i) => scan(p && p.tiles, i + 1));
    scan(layout && layout.quick && layout.quick.tiles, 0);
    return out;
}

/**
 * "id=wert" je Zeile oder mit ; getrennt (wie die Szenen-Kachel am Panel; "page=2" zählt hier nicht)
 *
 * @param {string} actions Aktionen
 * @returns {Array<[string, string]>} Schreibvorgänge
 */
function parseActions(actions) {
    /** @type {Array<[string, string]>} */
    const out = [];
    for (let part of String(actions || '').split(/[\n;]+/)) {
        part = part.trim();
        if (!part) {
            continue;
        }
        const eq = part.indexOf('=');
        const k = (eq > 0 ? part.slice(0, eq) : part).trim();
        const v = (eq > 0 ? part.slice(eq + 1) : part).trim();
        if (k && k !== 'page') {
            out.push([k, v]);
        }
    }
    return out;
}

const str = (v, def) => (v === undefined || v === null || v === '' ? def : String(v));
const has = s => typeof s === 'string' && s.length > 0;

/**
 * Was eine Aktion schreibt
 *
 * @param {any} plan Plan aus extract()
 * @param {any} a Aktion
 * @returns {Array<[string, string]>} [[id, wert]] – Werte als Text wie vom Panel
 */
function resolve(plan, a) {
    const c = plan.tile || {};
    const num =
        typeof a === 'number'
            ? a
            : typeof a === 'string' && /^-?\d+([.,]\d+)?$/.test(a)
              ? Number(a.replace(',', '.'))
              : NaN;
    switch (plan.type) {
        case 'switch':
            if (a === 'on') {
                return [[c.state, str(c.onValue, 'true')]];
            }
            if (a === 'off') {
                return [[c.state, str(c.offValue, 'false')]];
            }
            break;
        case 'button':
            return a === 'trig' ? [[c.state, str(c.value, 'true')]] : [];
        case 'scene':
            return a === 'trig' ? parseActions(c.actions) : [];
        case 'slider':
            return isNaN(num) ? [] : [[c.state, String(num)]];
        case 'shutter': {
            const inv = !!c.invert;
            if (a === 'up') {
                return has(c.up) ? [[c.up, str(c.upValue, 'true')]] : [[c.target, inv ? '0' : '100']];
            }
            if (a === 'down') {
                return has(c.down) ? [[c.down, str(c.downValue, 'true')]] : [[c.target, inv ? '100' : '0']];
            }
            if (!isNaN(num)) {
                const open = Math.max(0, Math.min(100, Math.round(num)));
                return [[c.target, String(inv ? 100 - open : open)]];
            }
            break;
        }
        case 'thermostat':
            if (a === 'on' || a === 'off') {
                return [[c.power, a === 'on' ? str(c.powerOn, 'true') : str(c.powerOff, 'false')]];
            }
            return isNaN(num) ? [] : [[c.target, String(num)]];
        case 'wheel':
            if (a === 'on' || a === 'off') {
                return [[c.power, a === 'on' ? str(c.powerOn, 'true') : str(c.powerOff, 'false')]];
            }
            if (typeof a === 'string' && /^#[0-9a-f]{6}$/i.test(a)) {
                /** @type {Array<[string, string]>} */
                const out = [[c.state, a]];
                if (has(c.power)) {
                    out.push([c.power, str(c.powerOn, 'true')]); // Farbe wählen schaltet ein
                }
                return out;
            }
            break;
        default:
            break;
    }
    return [];
}

/**
 * Zeitpunkt einer Regel an einem Tag
 *
 * @param {any} r Regel
 * @param {Date} day Tag (beliebige Uhrzeit, Ortszeit)
 * @param {{lat: number, lon: number}|null} loc Standort
 * @returns {number} ms seit 1970 (auf die Minute), NaN = an diesem Tag nicht
 */
function ruleTime(r, day, loc) {
    const wd = (day.getDay() + 6) % 7; // 0 = Montag
    const mask = r.d === undefined ? 127 : Number(r.d) & 127;
    if (!(mask & (1 << wd))) {
        return NaN;
    }
    const k = r.k || 't';
    if (k === 't') {
        const m = /^(\d{1,2}):(\d{2})$/.exec(String(r.t || ''));
        if (!m) {
            return NaN;
        }
        const d = new Date(day);
        d.setHours(Number(m[1]), Number(m[2]), 0, 0);
        return d.valueOf();
    }
    if ((k !== 'sr' && k !== 'ss') || !loc) {
        return NaN;
    }
    const noon = new Date(day);
    noon.setHours(12, 0, 0, 0);
    const s = sunTimes(noon, loc.lat, loc.lon)[k];
    if (!isFinite(s)) {
        return NaN;
    }
    const t = s + (Number(r.o) || 0) * 60000;
    return Math.floor(t / 60000) * 60000;
}

/**
 * Nächste Schaltung eines Plans nach einem Zeitpunkt
 *
 * @param {any} plan Plan
 * @param {number} after ms; gesucht wird streng danach
 * @param {{lat: number, lon: number}|null} loc Standort
 * @returns {{ts: number, r: number}|null} Zeitpunkt und Regel
 */
function nextAfter(plan, after, loc) {
    if (!plan.on) {
        return null;
    }
    let best = null;
    const base = new Date(after);
    base.setHours(12, 0, 0, 0);
    for (let off = -1; off <= 8; off++) {
        const day = new Date(base);
        day.setDate(base.getDate() + off);
        plan.rules.forEach((r, i) => {
            const t = ruleTime(r, day, loc);
            if (t > after && (!best || t < best.ts)) {
                best = { ts: t, r: i };
            }
        });
    }
    return best;
}

/** Führt die Pläne aller Panels aus */
class Scheduler {
    /**
     * @param {object} o Optionen
     * @param {any} o.log Logger
     * @param {(serial: string, plan: any, id: string, val: string) => Promise<void>} o.write Wert schreiben
     * @param {(serial: string) => void} o.changed Nächste Zeiten haben sich geändert (ans Panel schicken)
     */
    constructor(o) {
        this.log = o.log;
        this.write = o.write;
        this.changed = o.changed;
        /** @type {Map<string, any[]>} */
        this.plans = new Map();
        /** @type {{lat: number, lon: number}|null} */
        this.loc = null;
        this.last = Date.now();
        /** @type {NodeJS.Timeout|null} */
        this.timer = null;
        this.day = new Date().getDate();
        /** @type {Set<string>} Notfallebene: im Adapter gesperrt – "serial" (alle Pläne des Panels) oder "serial/sid" */
        this.off = new Set();
    }

    /**
     * Im Adapter gesperrt? Gilt unabhängig vom Panel, auch wenn es kaputt oder aus ist.
     *
     * @param {string} serial Panel
     * @param {string} [sid] Plan; ohne = alle Pläne des Panels
     * @returns {boolean} gesperrt
     */
    isOff(serial, sid) {
        return this.off.has(serial) || (sid !== undefined && this.off.has(`${serial}/${sid}`));
    }

    /**
     * @param {string} serial Panel
     * @param {string|undefined} sid Plan; ohne = alle Pläne des Panels
     * @param {boolean} off sperren
     */
    setOff(serial, sid, off) {
        const k = sid === undefined ? serial : `${serial}/${sid}`;
        if (off) {
            this.off.add(k);
        } else {
            this.off.delete(k);
        }
    }

    /**
     * @param {any} lat Breite
     * @param {any} lon Länge
     */
    setLocation(lat, lon) {
        const la = Number(lat);
        const lo = Number(lon);
        this.loc =
            isFinite(la) && isFinite(lo) && (la !== 0 || lo !== 0) && Math.abs(la) <= 90 ? { lat: la, lon: lo } : null;
    }

    /**
     * Pläne eines Panels ersetzen
     *
     * @param {string} serial Panel
     * @param {any[]} plans Pläne aus extract()
     */
    set(serial, plans) {
        this.plans.set(serial, plans || []);
    }

    /** @param {string} serial Panel */
    remove(serial) {
        this.plans.delete(serial);
    }

    /** jede Minute prüfen (kurz nach dem Minutenwechsel) */
    start() {
        const arm = () => {
            const now = Date.now();
            this.timer = setTimeout(
                () => {
                    this.tick().catch(e => this.log.warn(`Zeitpläne: ${e.message}`));
                    arm();
                },
                60000 - (now % 60000) + 500,
            );
        };
        this.last = Date.now();
        arm();
    }

    /** Minutenprüfung beenden */
    stop() {
        if (this.timer) {
            clearTimeout(this.timer);
        }
        this.timer = null;
    }

    /**
     * Fällige Schaltungen ausführen
     *
     * @param {number} [now] jetzt (für Tests)
     */
    async tick(now = Date.now()) {
        const from = Math.max(this.last, now - 10 * 60000); // nach langer Pause nicht alles nachholen
        this.last = now;
        for (const [serial, plans] of this.plans) {
            let fired = false;
            for (const plan of plans) {
                if (this.isOff(serial, plan.sid)) {
                    continue;
                }
                let t = from;
                for (let guard = 0; guard < 20; guard++) {
                    const e = nextAfter(plan, t, this.loc);
                    if (!e || e.ts > now) {
                        break;
                    }
                    t = e.ts;
                    fired = true;
                    await this.fire(serial, plan, e.r);
                }
            }
            if (fired) {
                this.changed(serial);
            }
        }
        const day = new Date(now).getDate();
        if (day !== this.day) {
            // neuer Tag: Sonnenzeiten neu, Texte am Panel neu
            this.day = day;
            for (const serial of this.plans.keys()) {
                this.changed(serial);
            }
        }
    }

    /**
     * @param {string} serial Panel
     * @param {any} plan Plan
     * @param {number} ri Regel
     */
    async fire(serial, plan, ri) {
        const r = plan.rules[ri];
        const writes = resolve(plan, r.a).filter(w => has(w[0]));
        if (!writes.length) {
            this.log.warn(
                `Zeitplan „${plan.label}“: Aktion ${JSON.stringify(r.a)} passt nicht zur Kachel – übersprungen`,
            );
            return;
        }
        this.log.info(`Zeitplan „${plan.label}“: ${writes.map(w => `${w[0]} = ${w[1]}`).join(', ')}`);
        for (const [id, val] of writes) {
            try {
                await this.write(serial, plan, id, val);
            } catch (e) {
                this.log.warn(`Zeitplan „${plan.label}“: ${id} – ${e.message}`);
            }
        }
    }

    /**
     * Nachricht fürs Panel
     *
     * @param {string} serial Panel
     * @param {number} [now] jetzt
     * @returns {any} {"t":"sched","n":{..},"note":".."}
     */
    message(serial, now = Date.now()) {
        const n = {};
        /** @type {string[]} */
        const off = [];
        let sun = false;
        for (const plan of this.plans.get(serial) || []) {
            if (plan.rules.some(r => r.k === 'sr' || r.k === 'ss')) {
                sun = true;
            }
            if (this.isOff(serial, plan.sid)) {
                off.push(plan.sid);
                continue;
            }
            const e = nextAfter(plan, now, this.loc);
            if (e) {
                n[plan.sid] = { ts: Math.round(e.ts / 1000), a: plan.rules[e.r].a, r: e.r };
            }
        }
        /** @type {any} */
        const m = { t: 'sched', n };
        if (off.length) {
            m.off = off;
        }
        if (this.off.has(serial)) {
            m.note = 'Alle Zeitpläne dieses Panels sind im Adapter gesperrt (Notfallebene)';
        } else if (sun && !this.loc) {
            m.note =
                'Standort fehlt in den ioBroker-Systemeinstellungen – Regeln mit Sonnenauf-/-untergang schalten nicht';
        }
        return m;
    }
}

// ---------------- Anzeige im Admin (Reiter „Zeitpläne“) ----------------

const DAYS = ['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So'];
const TYPE_NAMES = {
    switch: 'Schalter',
    button: 'Taster',
    scene: 'Szene',
    slider: 'Schieberegler',
    shutter: 'Rollladen',
    thermostat: 'Thermostat',
    wheel: 'Farbkreis',
};
const escHtml = v =>
    String(v === undefined || v === null ? '' : v).replace(
        /[&<>"']/g,
        ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch] || ch,
    );

/**
 * @param {number} m Wochentage (Bit 0 = Mo)
 * @returns {string} "täglich", "Mo–Fr", "Mo, Mi, Fr" …
 */
function daysText(m) {
    m &= 127;
    if (m === 127) {
        return 'täglich';
    }
    if (m === 31) {
        return 'Mo–Fr';
    }
    if (m === 96) {
        return 'Sa, So';
    }
    if (!m) {
        return 'nie';
    }
    const out = [];
    for (let i = 0; i < 7;) {
        if (!(m & (1 << i))) {
            i++;
            continue;
        }
        let j = i;
        while (j + 1 < 7 && m & (1 << (j + 1))) {
            j++;
        }
        out.push(j - i >= 2 ? `${DAYS[i]}–${DAYS[j]}` : j > i ? `${DAYS[i]}, ${DAYS[j]}` : DAYS[i]);
        i = j + 1;
    }
    return out.join(', ');
}

/**
 * @param {any} r Regel
 * @returns {string} "06:30", "Sonnenuntergang −15 min"
 */
function whenText(r) {
    const k = r.k || 't';
    if (k === 't') {
        return String(r.t || '');
    }
    const o = Number(r.o) || 0;
    return `${k === 'sr' ? 'Sonnenaufgang' : 'Sonnenuntergang'}${o ? ` ${o > 0 ? '+' : '−'}${Math.abs(o)} min` : ''}`;
}

/**
 * @param {any} plan Plan
 * @param {any} a Aktion
 * @returns {string} "an", "auslösen", "21,5 °C", "Farbe #ff8000"
 */
function actText(plan, a) {
    const names = { on: 'an', off: 'aus', trig: 'auslösen', up: 'auf', down: 'ab' };
    if (typeof a === 'string' && names[a]) {
        return names[a];
    }
    if (typeof a === 'string' && a[0] === '#') {
        return `Farbe ${a}`;
    }
    const c = plan.tile || {};
    const unit =
        plan.type === 'shutter'
            ? '% offen'
            : plan.type === 'thermostat'
              ? c.unit === undefined
                  ? '°C'
                  : c.unit
              : c.unit || '';
    return `${String(a).replace('.', ',')}${unit ? ` ${unit}` : ''}`;
}

/**
 * @param {number} ts ms
 * @param {number} now ms
 * @returns {string} "heute 06:30", "morgen 22:00", "Mi 06:30", "02.01. 06:30"
 */
function tsText(ts, now) {
    const d = new Date(ts);
    const n = new Date(now);
    const d0 = new Date(n.getFullYear(), n.getMonth(), n.getDate()).valueOf();
    const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    const days = Math.floor((ts - d0) / DAY_MS);
    if (days === 0) {
        return `heute ${hm}`;
    }
    if (days === 1) {
        return `morgen ${hm}`;
    }
    if (days > 1 && days < 7) {
        return `${DAYS[(d.getDay() + 6) % 7]} ${hm}`;
    }
    return `${String(d.getDate()).padStart(2, '0')}.${String(d.getMonth() + 1).padStart(2, '0')}. ${hm}`;
}

/**
 * Tabelle aller Zeitpläne
 *
 * @param {Scheduler} sched Scheduler
 * @param {(serial: string) => {name: string, online: boolean}} panelInfo Name und Zustand des Panels
 * @param {number} [now] jetzt
 * @returns {string} HTML
 */
function html(sched, panelInfo, now = Date.now()) {
    const td = 'style="padding:3px 14px 3px 0;vertical-align:top"';
    const rows = [];
    let sun = false;
    for (const [serial, plans] of sched.plans) {
        const p = panelInfo(serial);
        for (const plan of plans) {
            const blocked = sched.isOff(serial, plan.sid);
            const e = blocked ? null : nextAfter(plan, now, sched.loc);
            if (plan.rules.some(r => r.k === 'sr' || r.k === 'ss')) {
                sun = true;
            }
            const rules = plan.rules
                .map((r, i) => {
                    const t = `${daysText(r.d === undefined ? 127 : r.d)} · ${whenText(r)} → ${actText(plan, r.a)}`;
                    const sunOff = (r.k === 'sr' || r.k === 'ss') && !sched.loc;
                    return `<div${e && e.r === i ? ' style="font-weight:600"' : ''}${sunOff ? ' style="opacity:.5" title="Standort fehlt"' : ''}>${escHtml(t)}</div>`;
                })
                .join('');
            rows.push(
                `<tr>${[
                    `${escHtml(p.name)}<div style="opacity:.6">${escHtml(serial)}${p.online ? '' : ' · nicht verbunden'}</div>`,
                    `${escHtml(plan.label)}<div style="opacity:.6">${escHtml(TYPE_NAMES[plan.type] || plan.type)}${plan.page ? ` · Seite ${plan.page}` : ' · Schnellmenü'}</div>`,
                    blocked
                        ? '<span style="color:#d9822b">im Adapter gesperrt</span>'
                        : plan.on
                          ? 'aktiv'
                          : '<span style="opacity:.6">am Panel aus</span>',
                    rules,
                    e
                        ? `${escHtml(tsText(e.ts, now))}<div style="opacity:.6">${escHtml(actText(plan, plan.rules[e.r].a))}</div>`
                        : '–',
                ]
                    .map(x => `<td ${td}>${x}</td>`)
                    .join('')}</tr>`,
            );
        }
    }
    if (!rows.length) {
        return 'Noch keine Zeitpläne. Sie entstehen am Panel (lange auf eine Kachel drücken) oder im Designer der Panel-Weboberfläche bei der Kachel, ab Panel-Firmware 0.26.0.';
    }
    const head = ['Panel', 'Kachel', 'Zustand', 'Regeln', 'Nächste Schaltung']
        .map(h => `<th align="left" ${td}>${h}</th>`)
        .join('');
    const note =
        sun && !sched.loc
            ? '<p style="color:#d9822b">Standort fehlt in den ioBroker-Systemeinstellungen – Regeln mit Sonnenauf-/-untergang schalten nicht.</p>'
            : sched.loc
              ? `<p style="opacity:.6">Sonnenzeiten für ${sched.loc.lat.toFixed(2).replace('.', ',')}° / ${sched.loc.lon.toFixed(2).replace('.', ',')}° (ioBroker-Systemeinstellungen).</p>`
              : '';
    return `<table><tr>${head}</tr>${rows.join('')}</table>${note}`;
}

module.exports = { Scheduler, extract, resolve, nextAfter, ruleTime, sunTimes, parseActions, html, daysText };
