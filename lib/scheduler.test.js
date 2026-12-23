'use strict';

const { expect } = require('chai');
const { Scheduler, extract, resolve, nextAfter, sunTimes, parseActions, html, daysText } = require('./scheduler');

const BERLIN = { lat: 52.52, lon: 13.405 };
/** lokale Zeit (der Test läuft mit TZ=Europe/Berlin, siehe unten) */
const at = (y, mo, d, h, mi) => new Date(y, mo - 1, d, h, mi, 0, 0).valueOf();
const hm = ms => {
    const d = new Date(ms);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

describe('scheduler', () => {
    let tz;
    before(() => {
        tz = process.env.TZ;
        process.env.TZ = 'Europe/Berlin';
    });
    after(() => {
        if (tz === undefined) {
            delete process.env.TZ;
        } else {
            process.env.TZ = tz;
        }
    });

    it('Sonnenzeiten Berlin', () => {
        // 21.06.2026: Aufgang ~04:43, Untergang ~21:33 (MESZ); 21.12.2026: ~08:15 / ~15:54
        const s = sunTimes(new Date(at(2026, 6, 21, 12, 0)), BERLIN.lat, BERLIN.lon);
        expect(Math.abs(s.sr - at(2026, 6, 21, 4, 43)) / 60000).to.be.below(4);
        expect(Math.abs(s.ss - at(2026, 6, 21, 21, 33)) / 60000).to.be.below(4);
        const w = sunTimes(new Date(at(2026, 12, 21, 12, 0)), BERLIN.lat, BERLIN.lon);
        expect(Math.abs(w.sr - at(2026, 12, 21, 8, 15)) / 60000).to.be.below(4);
        expect(Math.abs(w.ss - at(2026, 12, 21, 15, 54)) / 60000).to.be.below(4);
    });

    it('Pläne aus dem Layout', () => {
        const layout = {
            pages: [
                {
                    tiles: [
                        {
                            type: 'switch',
                            label: 'Flur',
                            state: 'a.b',
                            sched: { sid: 'x1', rules: [{ d: 31, k: 't', t: '06:30', a: 'on' }] },
                        },
                        { type: 'value', state: 'c', sched: { sid: 'x2', rules: [{ a: 'on' }] } },
                        { type: 'switch', state: 'd', sched: { sid: 'x3', rules: [] } },
                    ],
                },
            ],
            quick: {
                tiles: [
                    {
                        type: 'button',
                        state: 'q',
                        sched: { sid: 'x4', on: false, rules: [{ k: 't', t: '08:00', a: 'trig' }] },
                    },
                ],
            },
        };
        const p = extract(layout);
        expect(p.map(x => x.sid)).to.deep.equal(['x1', 'x4']);
        expect(p[0].page).to.equal(1);
        expect(p[0].tile.sched).to.equal(undefined);
        expect(p[1].on).to.equal(false);
    });

    it('Aktionen je Kacheltyp', () => {
        expect(resolve({ type: 'switch', tile: { state: 's' } }, 'on')).to.deep.equal([['s', 'true']]);
        expect(resolve({ type: 'switch', tile: { state: 's', offValue: '0' } }, 'off')).to.deep.equal([['s', '0']]);
        expect(resolve({ type: 'button', tile: { state: 'b', value: '1' } }, 'trig')).to.deep.equal([['b', '1']]);
        expect(resolve({ type: 'scene', tile: { actions: 'a=1; b=aus\npage=2' } }, 'trig')).to.deep.equal([
            ['a', '1'],
            ['b', 'aus'],
        ]);
        expect(resolve({ type: 'slider', tile: { state: 'dim' } }, 40)).to.deep.equal([['dim', '40']]);
        expect(resolve({ type: 'shutter', tile: { target: 'pos', invert: true } }, 'up')).to.deep.equal([['pos', '0']]);
        expect(resolve({ type: 'shutter', tile: { target: 'pos', invert: true } }, 30)).to.deep.equal([['pos', '70']]);
        expect(resolve({ type: 'shutter', tile: { down: 'dn' } }, 'down')).to.deep.equal([['dn', 'true']]);
        expect(
            resolve({ type: 'thermostat', tile: { target: 'set', power: 'pw', powerOff: 'OFF' } }, 'off'),
        ).to.deep.equal([['pw', 'OFF']]);
        expect(resolve({ type: 'thermostat', tile: { target: 'set' } }, 21.5)).to.deep.equal([['set', '21.5']]);
        expect(resolve({ type: 'wheel', tile: { state: 'col', power: 'on' } }, '#ff8000')).to.deep.equal([
            ['col', '#ff8000'],
            ['on', 'true'],
        ]);
        expect(resolve({ type: 'switch', tile: { state: 's' } }, 'trig')).to.deep.equal([]);
        expect(parseActions('x=1;;y = 2 ')).to.deep.equal([
            ['x', '1'],
            ['y', '2'],
        ]);
    });

    it('nächste Schaltung: Wochentage und Uhrzeit', () => {
        const plan = {
            on: true,
            rules: [
                { d: 31, k: 't', t: '06:30', a: 'on' },
                { d: 127, k: 't', t: '22:00', a: 'off' },
            ],
        };
        // Mittwoch 23.12.2026 15:00 -> heute 22:00
        let e = nextAfter(plan, at(2026, 12, 23, 15, 0), null);
        expect(e).to.deep.equal({ ts: at(2026, 12, 23, 22, 0), r: 1 });
        // Freitag 25.12. 23:00 -> Samstag 22:00 (06:30 nur Mo–Fr)
        e = nextAfter(plan, at(2026, 12, 25, 23, 0), null);
        expect(e).to.deep.equal({ ts: at(2026, 12, 26, 22, 0), r: 1 });
        // Sonntag 27.12. 23:00 -> Montag 06:30
        e = nextAfter(plan, at(2026, 12, 27, 23, 0), null);
        expect(e).to.deep.equal({ ts: at(2026, 12, 28, 6, 30), r: 0 });
        expect(nextAfter({ ...plan, on: false }, at(2026, 12, 23, 15, 0), null)).to.equal(null);
    });

    it('Sonnenuntergang mit Versatz, ohne Standort nicht', () => {
        const plan = { on: true, rules: [{ d: 127, k: 'ss', o: -30, a: 'on' }] };
        const e = nextAfter(plan, at(2026, 12, 21, 12, 0), BERLIN);
        expect(hm(e.ts)).to.match(/^15:2\d$/);
        expect(nextAfter(plan, at(2026, 12, 21, 12, 0), null)).to.equal(null);
    });

    it('führt fällige Schaltungen genau einmal aus', async () => {
        const writes = [];
        const changed = [];
        const s = new Scheduler({
            log: { info: () => undefined, warn: () => undefined },
            write: async (serial, plan, id, val) => {
                writes.push(`${serial}:${id}=${val}`);
            },
            changed: serial => changed.push(serial),
        });
        s.set(
            'p1',
            extract({
                pages: [
                    {
                        tiles: [
                            {
                                type: 'switch',
                                label: 'L',
                                state: 'l',
                                sched: { sid: 'a', rules: [{ k: 't', t: '06:30', a: 'on' }] },
                            },
                        ],
                    },
                ],
            }),
        );
        s.last = at(2026, 12, 23, 6, 29);
        await s.tick(at(2026, 12, 23, 6, 29, 30));
        expect(writes).to.deep.equal([]);
        await s.tick(at(2026, 12, 23, 6, 30) + 500);
        expect(writes).to.deep.equal(['p1:l=true']);
        await s.tick(at(2026, 12, 23, 6, 31) + 500);
        expect(writes).to.deep.equal(['p1:l=true']);
        expect(changed).to.deep.equal(['p1']);
        const m = s.message('p1', at(2026, 12, 23, 7, 0));
        expect(m.n.a.ts).to.equal(at(2026, 12, 24, 6, 30) / 1000);
        expect(m.n.a.a).to.equal('on');
    });

    it('Hinweis ohne Standort', () => {
        const s = new Scheduler({ log: {}, write: async () => undefined, changed: () => undefined });
        s.set('p', [{ sid: 'z', on: true, rules: [{ k: 'sr', a: 'on' }], type: 'switch', tile: {} }]);
        expect(s.message('p').note).to.match(/Standort/);
        s.setLocation(52.5, 13.4);
        expect(s.message('p').note).to.equal(undefined);
    });
    it('Tabelle für den Admin', () => {
        expect(daysText(21)).to.equal('Mo, Mi, Fr');
        expect(daysText(31)).to.equal('Mo–Fr');
        const s = new Scheduler({ log: {}, write: async () => undefined, changed: () => undefined });
        expect(html(s, () => ({ name: '', online: false }))).to.match(/Noch keine Zeitpläne/);
        s.set(
            'p1',
            extract({
                pages: [
                    {
                        tiles: [
                            {
                                type: 'switch',
                                label: 'Lampe <1>',
                                state: 'x',
                                sched: { sid: 'a', rules: [{ d: 31, k: 't', t: '06:30', a: 'on' }] },
                            },
                        ],
                    },
                ],
            }),
        );
        const h = html(s, () => ({ name: 'Flur', online: true }), at(2026, 12, 23, 23, 0));
        expect(h).to.include('Lampe &lt;1&gt;');
        expect(h).to.include('Mo–Fr · 06:30 → an');
        expect(h).to.include('morgen 06:30');
    });
    it('Notfallebene: im Adapter gesperrt', async () => {
        const writes = [];
        const s = new Scheduler({
            log: { info: () => undefined, warn: () => undefined },
            write: async (serial, plan, id, val) => {
                writes.push(`${id}=${val}`);
            },
            changed: () => undefined,
        });
        const plans = extract({
            pages: [
                {
                    tiles: [
                        {
                            type: 'switch',
                            label: 'A',
                            state: 'a',
                            sched: { sid: 's1', rules: [{ k: 't', t: '06:30', a: 'on' }] },
                        },
                        {
                            type: 'switch',
                            label: 'B',
                            state: 'b',
                            sched: { sid: 's2', rules: [{ k: 't', t: '06:30', a: 'on' }] },
                        },
                    ],
                },
            ],
        });
        s.set('p', plans);
        s.setOff('p', 's1', true);
        s.last = at(2026, 12, 23, 6, 29);
        await s.tick(at(2026, 12, 23, 6, 30) + 500);
        expect(writes).to.deep.equal(['b=true']);
        const m = s.message('p', at(2026, 12, 23, 7, 0));
        expect(m.off).to.deep.equal(['s1']);
        expect(m.n.s1).to.equal(undefined);
        s.setOff('p', undefined, true);
        s.last = at(2026, 12, 24, 6, 29);
        await s.tick(at(2026, 12, 24, 6, 30) + 500);
        expect(writes).to.deep.equal(['b=true']);
        expect(s.message('p').note).to.match(/gesperrt/);
        s.setOff('p', undefined, false);
        s.setOff('p', 's1', false);
        expect(s.isOff('p', 's1')).to.equal(false);
    });
});
