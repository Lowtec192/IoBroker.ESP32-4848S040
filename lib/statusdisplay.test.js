'use strict';

const { expect } = require('chai');
const { SdDevice, levelToPct, pctToLevel, cleanId } = require('./statusdisplay');

/** Ersatz für den Adapter: merkt sich Objekte und Zustände */
function fakeAdapter() {
    const objs = {},
        states = {};
    return {
        objs,
        states,
        log: { info: () => undefined, warn: () => undefined, debug: () => undefined },
        extendObjectAsync: async (id, o) => (objs[id] = o),
        setStateChangedAsync: async (id, v) => (states[id] = v && typeof v === 'object' && 'val' in v ? v.val : v),
        setStateAsync: async (id, v) => (states[id] = v && typeof v === 'object' && 'val' in v ? v.val : v),
        getStateAsync: async id => (id in states ? { val: states[id] } : null),
    };
}

describe('statusdisplay', () => {
    it('Helligkeit: Stufe 0..15 <-> %', () => {
        expect(levelToPct(0)).to.equal(0);
        expect(levelToPct(6)).to.equal(40);
        expect(levelToPct(15)).to.equal(100);
        expect(levelToPct(99)).to.equal(100);
        expect(pctToLevel(100)).to.equal(15);
        expect(pctToLevel(40)).to.equal(6);
        expect(pctToLevel(-5)).to.equal(0);
        for (let l = 0; l <= 15; l++) {
            expect(pctToLevel(levelToPct(l))).to.equal(l);
        }
    });

    it('cleanId ersetzt Punkte, Leerzeichen und verbotene Zeichen', () => {
        expect(cleanId('AM8 Heavy')).to.equal('AM8_Heavy');
        expect(cleanId('a.b*c')).to.equal('a_b_c');
    });

    it('legt Kanäle unter der Seriennummer an und meldet Tasterdrücke', async () => {
        const a = fakeAdapter();
        const c = { serial: 'c0ffee', label: () => 'Rack' };
        const d = new SdDevice(a, c);
        await d.ensureObjects();
        expect(a.objs['c0ffee.display.mode'].common.write).to.equal(true);
        expect(a.states['c0ffee.text.prioBlink']).to.equal(false);
        const s = {
            mode: 'auto',
            brightness: 9,
            heap_block: 90000,
            services: [{ key: 'pv', label: '4,2 kW', v: 4200, s: '', stale: false }],
            buttons: [{ n: 1, name: 'Flur', count: 3, last: 'short' }],
        };
        await d.apply(s);
        expect(a.states['c0ffee.control.brightness']).to.equal(60);
        expect(a.states['c0ffee.info.heapBlock']).to.equal(88);
        expect(a.states['c0ffee.services.pv.value']).to.equal(4200);
        expect(a.states['c0ffee.buttons.b1.pressed']).to.equal(undefined); // erste Abfrage: kein Druck
        await d.apply({ ...s, buttons: [{ n: 1, name: 'Flur', count: 4, last: 'long' }] });
        expect(a.states['c0ffee.buttons.b1.pressed']).to.equal('long');
    });

    it('Befehle gehen an die richtigen Pfade', async () => {
        const a = fakeAdapter();
        const calls = [];
        const c = {
            serial: 'c0ffee',
            label: () => 'Rack',
            panel: { rest: async (path, body) => calls.push([path, body]) },
        };
        const d = new SdDevice(a, c);
        d.last = { mode: 'clock', brightness: 5 };
        d.lastMode = 'clock';
        expect(await d.command('display.power', false)).to.equal(false);
        expect(await d.command('display.power', true)).to.equal(true);
        expect(await d.command('control.brightness', 50)).to.equal(50);
        expect(await d.command('control.restart', true)).to.equal(true);
        expect(calls).to.deep.equal([
            ['/api/cmd', { mode: 'off' }],
            ['/api/cmd', { mode: 'clock' }],
            ['/api/cmd', { brightness: 8 }],
            ['/api/reboot', {}],
        ]);
        expect(a.states['c0ffee.display.brightness']).to.equal(8);
        let err = '';
        await d.command('display.mode', 'disco').catch(e => (err = e.message));
        expect(err).to.match(/unbekannter Modus/);
    });
});
