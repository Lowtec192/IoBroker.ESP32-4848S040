'use strict';

/**
 * Verläufe aufzeichnen und abfragen.
 *
 * Arten der Aufzeichnung je Datenpunkt:
 *   interval   Mittelwert je 5 Minuten (zeitlich gewichtet), für Messwerte
 *   change     jede Änderung, für Schaltzustände
 *
 * Geschrieben wird gesammelt (flush). Werte der Art "interval", die älter als rawDays sind, werden zu
 * Stundenwerten (Mittel, Minimum, Maximum) verdichtet und bleiben dauerhaft.
 */

const SLOT = 300000;
const HOUR = 3600000;

/**
 * Wert als Zahl; undefined, wenn er keine ist
 *
 * @param {any} v Wert
 * @returns {number|undefined} Zahl
 */
function toNum(v) {
    if (typeof v === 'number') {
        return Number.isFinite(v) ? v : undefined;
    }
    if (typeof v === 'boolean') {
        return v ? 1 : 0;
    }
    if (typeof v === 'string' && v.trim() !== '') {
        const n = Number(v.trim().replace(',', '.'));
        return Number.isFinite(n) ? n : undefined;
    }
    return undefined;
}

const round = n => Math.round(n * 1e6) / 1e6;

/** Aufzeichnung und Abfrage, ohne ioBroker-Bezug (die Anbindung steckt in lib/storage.js) */
class History {
    /**
     * @param {import('./db').Db} db Datenbank
     * @param {{rawDays?: number, now?: () => number}} [opts] Optionen
     */
    constructor(db, opts = {}) {
        this.db = db;
        this.rawDays = Math.max(7, Number(opts.rawDays) || 365);
        this.now = opts.now || Date.now;
        /** @type {Map<string, any>} laufende Aufzeichnungen nach ID */
        this.live = new Map();
        /** @type {[number, number, number][]} noch nicht geschriebene Zeilen (sid, ts, val) */
        this.pending = [];
    }

    /**
     * @param {string} oid ioBroker-ID
     * @returns {any} Zeile aus series oder undefined
     */
    series(oid) {
        return this.db.get('SELECT * FROM series WHERE oid = ?', oid);
    }

    /**
     * Aufzeichnung beginnen oder Einstellungen ändern
     *
     * @param {string} oid ioBroker-ID
     * @param {{type?: string, mode?: string, minDelta?: number, auto?: boolean}} o Einstellungen
     */
    start(oid, o) {
        const type = o.type === 'boolean' ? 'boolean' : 'number';
        const mode = o.mode === 'change' ? 'change' : 'interval';
        this.db.run(
            `INSERT INTO series (oid, type, mode, auto, autoOff) VALUES (?, ?, ?, ?, 0)
             ON CONFLICT (oid) DO UPDATE SET type = excluded.type, mode = excluded.mode, auto = excluded.auto, autoOff = 0`,
            oid,
            type,
            mode,
            o.auto ? 1 : 0,
        );
        const sid = Number(this.series(oid).sid);
        const old = this.live.get(oid);
        if (old && old.mode === mode) {
            old.type = type;
            old.minDelta = Number(o.minDelta) || 0;
            return;
        }
        if (old) {
            this._closeSlot(old, this.now());
        }
        this.live.set(oid, {
            sid,
            type,
            mode,
            minDelta: Number(o.minDelta) || 0,
            val: old ? old.val : undefined, // letzter bekannter Wert
            t: this.now(), // bis hierhin ist der Wert in sum eingerechnet
            slot: Math.floor(this.now() / SLOT),
            sum: 0,
            dur: 0,
            stored: undefined, // Art change: zuletzt gespeicherter Wert
        });
    }

    /**
     * Aufzeichnung beenden, die Daten bleiben
     *
     * @param {string} oid ioBroker-ID
     */
    stop(oid) {
        const s = this.live.get(oid);
        if (s) {
            this._closeSlot(s, this.now());
            this.live.delete(oid);
        }
    }

    /**
     * Neuer Wert
     *
     * @param {string} oid ioBroker-ID
     * @param {any} val Wert
     * @param {number} [ts] Zeitpunkt
     */
    sample(oid, val, ts) {
        const s = this.live.get(oid);
        const v = toNum(val);
        if (!s || v === undefined) {
            return;
        }
        const now = this.now();
        if (s.mode === 'change') {
            const diff = s.stored === undefined ? Infinity : Math.abs(v - s.stored);
            s.val = v;
            if (diff > 0 && diff >= s.minDelta) {
                s.stored = v;
                this.pending.push([s.sid, Math.min(ts || now, now), v]);
            }
            return;
        }
        this._advance(s, now);
        s.val = v;
    }

    /**
     * Wert bis "now" in den laufenden Abschnitt einrechnen, volle Abschnitte ablegen
     *
     * @param {any} s Aufzeichnung
     * @param {number} now Zeitpunkt
     */
    _advance(s, now) {
        if (now < s.t) {
            s.t = now; // Uhr wurde zurückgestellt
            s.slot = Math.floor(now / SLOT);
            s.sum = s.dur = 0;
            return;
        }
        while (Math.floor(now / SLOT) > s.slot) {
            const end = (s.slot + 1) * SLOT;
            if (s.val !== undefined) {
                s.sum += s.val * (end - s.t);
                s.dur += end - s.t;
            }
            if (s.dur > 0) {
                this.pending.push([s.sid, s.slot * SLOT, round(s.sum / s.dur)]);
            }
            s.sum = s.dur = 0;
            s.t = end;
            s.slot++;
            if (now - end > 12 * SLOT) {
                // Rechner hat geschlafen: die Zeit dazwischen bleibt eine Lücke
                s.slot = Math.floor(now / SLOT);
                s.t = now;
            }
        }
        if (s.val !== undefined) {
            s.sum += s.val * (now - s.t);
            s.dur += now - s.t;
        }
        s.t = now;
    }

    /**
     * @param {any} s Aufzeichnung
     * @param {number} now Zeitpunkt
     */
    _closeSlot(s, now) {
        if (s.mode !== 'interval') {
            return;
        }
        this._advance(s, now);
        if (s.dur > 0) {
            this.pending.push([s.sid, s.slot * SLOT, round(s.sum / s.dur)]);
        }
        s.sum = s.dur = 0;
    }

    /** Regelmäßig aufrufen (z. B. alle 30 s): abgelaufene Abschnitte ablegen */
    tick() {
        const now = this.now();
        for (const s of this.live.values()) {
            if (s.mode === 'interval') {
                this._advance(s, now);
            }
        }
    }

    /** Gesammelte Zeilen schreiben */
    flush() {
        if (!this.pending.length) {
            return;
        }
        const rows = this.pending;
        this.pending = [];
        this.db.tx(() => {
            for (const r of rows) {
                // gleicher Abschnitt nach einem Neustart: beide Teile mitteln
                this.db.run(
                    `INSERT INTO raw (sid, ts, val) VALUES (?, ?, ?)
                     ON CONFLICT (sid, ts) DO UPDATE SET val = (val + excluded.val) / 2`,
                    ...r,
                );
            }
        });
    }

    /** Vor dem Beenden: angefangene Abschnitte ablegen und alles schreiben */
    finish() {
        for (const oid of [...this.live.keys()]) {
            this.stop(oid);
        }
        this.flush();
    }

    /** Alte 5-Minuten-Werte zu Stundenwerten verdichten (einmal täglich) */
    compact() {
        this.flush();
        const limit = Math.floor((this.now() - this.rawDays * 24 * HOUR) / HOUR) * HOUR;
        this.db.tx(() => {
            this.db.run(
                `INSERT OR REPLACE INTO hourly (sid, ts, val, mn, mx)
                 SELECT r.sid, r.ts / ${HOUR} * ${HOUR}, avg(r.val), min(r.val), max(r.val)
                 FROM raw r JOIN series s ON s.sid = r.sid AND s.mode = 'interval'
                 WHERE r.ts < ? GROUP BY 1, 2`,
                limit,
            );
            this.db.run(
                "DELETE FROM raw WHERE ts < ? AND sid IN (SELECT sid FROM series WHERE mode = 'interval')",
                limit,
            );
        });
    }

    /**
     * Gespeicherte Werte eines Zeitraums, zeitlich sortiert, dazu der laufende Abschnitt
     *
     * @param {string} oid ioBroker-ID
     * @param {number} start von
     * @param {number} end bis
     * @param {boolean} [before] letzten Wert vor "start" mitliefern (für Stufen)
     * @returns {{type: string, mode: string, rows: {ts: number, val: number, mn?: number, mx?: number}[]}|null} Werte
     */
    rows(oid, start, end, before) {
        const ser = this.series(oid);
        if (!ser) {
            return null;
        }
        this.tick();
        this.flush();
        const sid = ser.sid;
        /** @type {any[]} */
        const rows = this.db.all(
            'SELECT ts, val, mn, mx FROM hourly WHERE sid = ? AND ts BETWEEN ? AND ? ORDER BY ts',
            sid,
            start,
            end,
        );
        const raw = this.db.all(
            'SELECT ts, val FROM raw WHERE sid = ? AND ts BETWEEN ? AND ? ORDER BY ts',
            sid,
            start,
            end,
        );
        for (const r of raw) {
            rows.push(r);
        }
        if (before) {
            const b = this.db.get(
                'SELECT ts, val FROM raw WHERE sid = ? AND ts < ? ORDER BY ts DESC LIMIT 1',
                sid,
                start,
            );
            if (b) {
                rows.unshift(b);
            }
        }
        const s = this.live.get(oid);
        const now = this.now();
        if (s && s.mode === 'interval' && s.val !== undefined && now >= start && now <= end) {
            const ts = s.slot * SLOT;
            const last = rows[rows.length - 1];
            if (ts >= start && (!last || last.ts < ts) && s.dur > 0) {
                rows.push({ ts, val: round(s.sum / s.dur) });
            }
        }
        return { type: ser.type, mode: ser.mode, rows };
    }

    /**
     * Gleich lange Abschnitte für ein Diagramm am Panel, der letzte endet jetzt
     *
     * @param {string} oid ioBroker-ID
     * @param {number} hours Zeitraum
     * @param {number} n gewünschte Anzahl Punkte
     * @returns {(number|null)[]|null} Werte (null = Lücke), null = wird nicht aufgezeichnet
     */
    panelSeries(oid, hours, n) {
        const now = this.now();
        const span = Math.max(1, hours) * HOUR;
        const r = this.rows(oid, now - span, now, true);
        if (!r) {
            return null;
        }
        // feiner als aufgezeichnet geht nicht: sonst entstünden Lücken zwischen den Punkten
        const step0 = r.mode === 'interval' && r.rows.length && r.rows[r.rows.length - 1].mn === undefined ? SLOT : 0;
        const hourly = r.rows.some(x => x.mn !== undefined && x.mn !== null);
        const minStep = hourly ? HOUR : step0;
        n = Math.max(2, Math.min(400, Math.round(n)));
        if (minStep) {
            n = Math.max(2, Math.min(n, Math.floor(span / minStep)));
        }
        const step = span / n;
        const t0 = now - span;
        /** @type {(number|null)[]} */
        const out = [];
        if (r.mode === 'change') {
            // Stufen: Wert gilt, bis der nächste kommt
            let i = 0;
            let cur = null;
            for (let b = 0; b < n; b++) {
                const end = t0 + (b + 1) * step;
                while (i < r.rows.length && r.rows[i].ts <= end) {
                    cur = r.rows[i++].val;
                }
                out.push(cur);
            }
            return out;
        }
        const sum = new Float64Array(n);
        const cnt = new Uint32Array(n);
        for (const x of r.rows) {
            const b = Math.floor((x.ts + (minStep || 0) / 2 - t0) / step);
            const k = b === n ? n - 1 : b;
            if (k >= 0 && k < n && x.ts >= t0 - SLOT) {
                sum[k] += x.val;
                cnt[k]++;
            }
        }
        for (let b = 0; b < n; b++) {
            out.push(cnt[b] ? round(sum[b] / cnt[b]) : null);
        }
        const s = this.live.get(oid);
        if (s && s.val !== undefined) {
            out[n - 1] = s.val; // rechts steht immer der aktuelle Wert
        }
        return out;
    }

    /**
     * Abfrage wie bei den ioBroker-Adaptern history/sql (Nachricht getHistory, z. B. aus eCharts)
     *
     * @param {string} oid ioBroker-ID
     * @param {any} o Optionen (start, end, count, limit, step, aggregate, ignoreNull, returnNewestEntries, round, ...)
     * @returns {{result: any[], step: number|null}} Werte
     */
    getHistory(oid, o = {}) {
        const ms = v => (v === undefined || v === null || v === '' ? undefined : new Date(v).getTime());
        const now = this.now();
        let end = ms(o.end) || now + 5000;
        const noStart = !ms(o.start);
        let start = ms(o.start) || end - 7 * 24 * HOUR;
        if (start > end) {
            [start, end] = [end, start];
        }
        let agg = String(o.aggregate || (o.step ? 'average' : 'none'));
        if (
            ![
                'none',
                'onchange',
                'minmax',
                'average',
                'min',
                'max',
                'total',
                'count',
                'percentile',
                'quantile',
                'integral',
            ].includes(agg)
        ) {
            agg = 'average';
        }
        const limit = Math.max(1, Number(o.limit) || Number(o.count) || 500);
        const plain = agg === 'none' || agg === 'onchange';
        const data = this.rows(oid, start, end, plain || undefined);
        if (!data) {
            return { result: [], step: null };
        }
        const bool = data.type === 'boolean';
        const digits = o.round !== undefined && o.round !== null && o.round !== '' ? Number(o.round) : null;
        const fix = v =>
            v === null
                ? null
                : digits === null || Number.isNaN(digits)
                  ? v
                  : Math.round(v * 10 ** digits) / 10 ** digits;
        const item = (ts, val) => {
            /** @type {any} */
            const e = { ts: Math.round(ts), val: plain && bool && val !== null ? !!val : fix(val) };
            if (o.ack) {
                e.ack = true;
            }
            if (o.q) {
                e.q = 0;
            }
            if (o.addId) {
                e.id = oid;
            }
            return e;
        };

        if (plain) {
            let rows = data.rows;
            if (agg === 'onchange') {
                rows = rows.filter((r, i) => !i || r.val !== rows[i - 1].val);
            }
            // aktueller Wert als letzter Punkt, damit Linien bis zum rechten Rand laufen
            const s = this.live.get(oid);
            const list = rows.map(r => item(r.ts, r.val));
            const t = Math.min(now, end);
            if (s && s.val !== undefined && now - end < 5000 && (!list.length || list[list.length - 1].ts < t)) {
                list.push(item(t, s.val));
            }
            const newest = o.returnNewestEntries || (noStart && (o.count || o.limit));
            return { result: newest ? list.slice(-limit) : list.slice(0, limit), step: null };
        }

        let step = Number(o.step) || 0;
        if (step <= 0) {
            step = Math.max(1000, (end - start) / Math.max(1, Number(o.count) || Number(o.limit) || 500));
        }
        const n = Math.min(50000, Math.max(1, Math.ceil((end - start) / step)));
        /** @type {({mn: number, mx: number, tmn: number, tmx: number, sum: number, c: number, f: any, l: any}|undefined)[]} */
        const b = new Array(n);
        for (const r of data.rows) {
            const k = Math.min(n - 1, Math.floor((r.ts - start) / step));
            if (k < 0) {
                continue;
            }
            const lo = r.mn === undefined || r.mn === null ? r.val : r.mn;
            const hi = r.mx === undefined || r.mx === null ? r.val : r.mx;
            const e = b[k];
            if (!e) {
                b[k] = { mn: lo, mx: hi, tmn: r.ts, tmx: r.ts, sum: r.val, c: 1, f: r, l: r };
                continue;
            }
            if (lo < e.mn) {
                e.mn = lo;
                e.tmn = r.ts;
            }
            if (hi > e.mx) {
                e.mx = hi;
                e.tmx = r.ts;
            }
            e.sum += r.val;
            e.c++;
            e.l = r;
        }
        const out = [];
        const ign = o.ignoreNull;
        let last = null;
        for (let k = 0; k < n; k++) {
            const e = b[k];
            const mid = start + k * step + step / 2;
            if (!e) {
                if (agg === 'count' || agg === 'total') {
                    out.push(item(mid, 0));
                } else if (ign === true || ign === 'true') {
                    if (last !== null) {
                        out.push(item(mid, last));
                    }
                } else if (ign === 0 || ign === '0') {
                    out.push(item(mid, 0));
                } else if (agg !== 'minmax') {
                    out.push(item(mid, null));
                }
                continue;
            }
            if (agg === 'minmax') {
                const pts = new Map([
                    [e.f.ts, e.f.val],
                    [e.l.ts, e.l.val],
                ]);
                pts.set(e.tmn, e.mn);
                if (e.tmx !== e.tmn) {
                    pts.set(e.tmx, e.mx);
                }
                for (const [ts, v] of [...pts].sort((x, y) => x[0] - y[0])) {
                    out.push(item(ts, v));
                }
                last = e.l.val;
                continue;
            }
            const v =
                agg === 'min'
                    ? e.mn
                    : agg === 'max'
                      ? e.mx
                      : agg === 'total'
                        ? e.sum
                        : agg === 'count'
                          ? e.c
                          : e.sum / e.c;
            last = round(v);
            out.push(item(mid, last));
        }
        return { result: out, step };
    }
}

module.exports = { History, toNum, SLOT, HOUR };
