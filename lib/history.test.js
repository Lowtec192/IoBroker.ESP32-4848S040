'use strict';

const { expect } = require('chai');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Db } = require('./db');
const { History, toNum, SLOT, HOUR } = require('./history');

const T0 = 1800000000000 - (1800000000000 % HOUR); // volle Stunde
const DAY = 24 * HOUR;

describe('history', () => {
    let dir, db, h, now;
    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-'));
        db = new Db(path.join(dir, 'x', 'test.db'));
        now = T0;
        h = new History(db, { rawDays: 30, now: () => now });
    });
    afterEach(() => {
        db.close();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('wandelt Werte in Zahlen', () => {
        expect(toNum('21,5 ')).to.equal(21.5);
        expect(toNum(true)).to.equal(1);
        expect(toNum('')).to.equal(undefined);
        expect(toNum('an')).to.equal(undefined);
        expect(toNum(null)).to.equal(undefined);
        expect(toNum(NaN)).to.equal(undefined);
    });

    it('interval: zeitlich gewichteter Mittelwert je 5 Minuten', () => {
        h.start('a', { type: 'number' });
        h.sample('a', 10);
        now = T0 + SLOT / 2;
        h.sample('a', 20);
        now = T0 + SLOT + 1000;
        h.tick();
        h.flush();
        expect(db.all('SELECT ts, val FROM raw')).to.deep.equal([{ ts: T0, val: 15 }].map(r => Object.assign(Object.create(null), r)));
        // Wert bleibt ohne Änderung bestehen
        now = T0 + 4 * SLOT;
        h.tick();
        h.flush();
        expect(db.all('SELECT val FROM raw ORDER BY ts').map(r => r.val)).to.deep.equal([15, 20, 20, 20]);
    });

    it('lange Pause (Rechner schlief) wird eine Lücke, keine erfundenen Werte', () => {
        h.start('a', { type: 'number' });
        h.sample('a', 10);
        now = T0 + 10 * HOUR;
        h.tick();
        h.flush();
        expect(db.get('SELECT count(*) AS n FROM raw').n).to.equal(1);
    });

    it('Neustart mitten im Abschnitt überschreibt den ersten Teil nicht', () => {
        h.start('a', { type: 'number' });
        h.sample('a', 10);
        now = T0 + 60000;
        h.finish();
        const h2 = new History(db, { now: () => now });
        h2.start('a', { type: 'number' });
        h2.sample('a', 20);
        now = T0 + 120000;
        h2.finish();
        expect(db.all('SELECT val FROM raw').map(r => r.val)).to.deep.equal([15]);
    });

    it('change: jede Änderung, Mindeständerung', () => {
        h.start('s', { type: 'boolean', mode: 'change' });
        for (const v of [true, true, false, true]) {
            now += 1000;
            h.sample('s', v);
        }
        h.start('n', { type: 'number', mode: 'change', minDelta: 0.5 });
        for (const v of [1, 1.2, 1.4, 1.6, 2]) {
            now += 1000;
            h.sample('n', v);
        }
        h.flush();
        const of = id => db.all('SELECT val FROM raw JOIN series USING (sid) WHERE oid = ? ORDER BY ts', id).map(r => r.val);
        expect(of('s')).to.deep.equal([1, 0, 1]);
        expect(of('n')).to.deep.equal([1, 1.6]);
    });

    it('verdichtet alte Werte zu Stunden und findet sie wieder', () => {
        h.start('a', { type: 'number' });
        const sid = h.series('a').sid;
        db.tx(() => {
            for (let i = 0; i < 12 * 24 * 40; i++) {
                db.run('INSERT INTO raw VALUES (?, ?, ?)', sid, T0 - 40 * DAY + i * SLOT, i % 12);
            }
        });
        h.compact();
        expect(db.get('SELECT count(*) AS n FROM hourly').n).to.equal(240);
        expect({ ...db.get('SELECT val, mn, mx FROM hourly LIMIT 1') }).to.deep.equal({ val: 5.5, mn: 0, mx: 11 });
        expect(db.get('SELECT min(ts) AS t FROM raw').t).to.equal(T0 - 30 * DAY);
        h.compact(); // zweimal ändert nichts
        expect(db.get('SELECT count(*) AS n FROM hourly').n).to.equal(240);
        const r = h.getHistory('a', { start: T0 - 40 * DAY, end: T0, aggregate: 'max', count: 40 });
        expect(r.result).to.have.length(40);
        expect(r.result.every(x => x.val === 11)).to.equal(true);
    });

    it('panelSeries: gleichmäßige Punkte, Lücken als null, rechts der aktuelle Wert', () => {
        h.start('a', { type: 'number' });
        const sid = h.series('a').sid;
        for (let i = 1; i <= 6; i++) {
            db.run('INSERT INTO raw VALUES (?, ?, ?)', sid, T0 - i * SLOT, 7);
        }
        h.sample('a', 9);
        const v = h.panelSeries('a', 1, 96);
        expect(v).to.have.length(12); // feiner als 5 Minuten gibt es nicht
        expect(v.slice(0, 6)).to.deep.equal([null, null, null, null, null, null]);
        expect(v.slice(6, 11)).to.deep.equal([7, 7, 7, 7, 7]);
        expect(v[11]).to.equal(9);
        expect(h.panelSeries('gibtsnicht', 1, 96)).to.equal(null);
    });

    it('panelSeries: Schaltzustand als Stufen, Zustand vor dem Zeitraum zählt', () => {
        h.start('s', { type: 'boolean', mode: 'change' });
        const sid = h.series('s').sid;
        db.run('INSERT INTO raw VALUES (?, ?, ?)', sid, T0 - 5 * HOUR, 1);
        db.run('INSERT INTO raw VALUES (?, ?, ?)', sid, T0 - 30 * 60000, 0);
        expect(h.panelSeries('s', 1, 4)).to.deep.equal([1, 0, 0, 0]);
    });

    it('getHistory wie beim Adapter history', () => {
        h.start('a', { type: 'number' });
        const sid = h.series('a').sid;
        for (let i = 0; i < 24; i++) {
            db.run('INSERT INTO raw VALUES (?, ?, ?)', sid, T0 - 2 * HOUR + i * SLOT, i);
        }
        const o = { start: T0 - 2 * HOUR, end: T0 };
        expect(h.getHistory('a', { ...o, aggregate: 'none' }).result).to.have.length(24);
        expect(h.getHistory('a', { ...o, aggregate: 'none', limit: 3 }).result.map(x => x.val)).to.deep.equal([0, 1, 2]);
        expect(h.getHistory('a', { ...o, aggregate: 'none', limit: 3, returnNewestEntries: true }).result.map(x => x.val)).to.deep.equal([21, 22, 23]);
        const avg = h.getHistory('a', { ...o, aggregate: 'average', step: HOUR });
        expect(avg.step).to.equal(HOUR);
        expect(avg.result.map(x => x.val)).to.deep.equal([5.5, 17.5]);
        expect(h.getHistory('a', { ...o, aggregate: 'count', step: HOUR }).result.map(x => x.val)).to.deep.equal([12, 12]);
        expect(h.getHistory('a', { ...o, aggregate: 'average', step: HOUR, round: 0 }).result[0].val).to.equal(6);
        const mm = h.getHistory('a', { ...o, aggregate: 'minmax', step: HOUR }).result;
        expect(mm.map(x => x.val)).to.deep.equal([0, 11, 12, 23]);
        // Lücken
        const gap = h.getHistory('a', { start: T0 - 3 * HOUR, end: T0, aggregate: 'average', step: HOUR });
        expect(gap.result[0].val).to.equal(null);
        expect(h.getHistory('a', { start: T0 - 3 * HOUR, end: T0, aggregate: 'average', step: HOUR, ignoreNull: 0 }).result[0].val).to.equal(0);
        expect(h.getHistory('gibtsnicht', o)).to.deep.equal({ result: [], step: null });
    });

    it('abgeschaltet: Daten bleiben, neue kommen nicht dazu', () => {
        h.start('a', { type: 'number' });
        h.sample('a', 1);
        now += SLOT;
        h.stop('a');
        h.sample('a', 5);
        now += SLOT;
        h.tick();
        h.flush();
        expect(db.get('SELECT count(*) AS n FROM raw').n).to.equal(1);
    });
});
