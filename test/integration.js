'use strict';

const path = require('path');
const { expect } = require('chai');
const { tests } = require('@iobroker/testing');
const dgram = require('dgram');
const { createMockPanel } = require('./lib/mockPanel');

const wait = ms => new Promise(r => setTimeout(r, ms));

/**
 * Wartet, bis cond() wahr ist (oder bricht nach ms ab)
 *
 * @param {() => Promise<boolean>} cond Bedingung
 * @param {number} ms Zeitlimit
 */
async function until(cond, ms = 8000) {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
        if (await cond()) {
            return;
        }
        await wait(100);
    }
    throw new Error(`Zeitlimit: ${cond.toString().slice(0, 200)}`);
}

tests.integration(path.join(__dirname, '..'), {
    defineAdditionalTests({ suite }) {
        suite('gegen ein nachgebildetes Panel', getHarness => {
            let harness, mock;
            const NS = 'esp32-4848s040.0';
            const get = async id => {
                const s = await harness.states.getStateAsync(`${NS}.${id}`);
                return s && s.val;
            };
            const getS = id => harness.states.getStateAsync(id);
            const set = (id, val) => harness.states.setStateAsync(`${NS}.${id}`, { val, ack: false });

            before(async function () {
                this.timeout(60000);
                mock = await createMockPanel({ apiKey: 'geheim' }).listen();
                harness = getHarness();
                for (const [id, type, extra] of [
                    ['0_userdata.0.licht', 'boolean', {}],
                    ['0_userdata.0.temp', 'number', { min: 4, max: 30 }],
                    ['0_userdata.0.text', 'string', {}],
                ]) {
                    await harness.objects.setObjectAsync(id, {
                        type: 'state',
                        common: { name: id, type, role: 'state', read: true, write: true, ...extra },
                        native: {},
                    });
                }
                await harness.states.setStateAsync('0_userdata.0.licht', { val: true, ack: true });
                await harness.states.setStateAsync('0_userdata.0.temp', { val: 21.5, ack: true });
                await harness.changeAdapterConfig('esp32-4848s040', {
                    native: {
                        panels: [
                            { enabled: true, name: 'Flur', host: `127.0.0.1:${mock.httpPort}`, apiKey: '', wsPort: mock.wsPort },
                            { enabled: false, name: 'aus', host: '127.0.0.1:1', apiKey: '' },
                        ],
                        apiKey: 'geheim',
                        interval: 10,
                        timeout: 2,
                        onlyAck: false,
                        toastSeconds: 5,
                        mxEnabled: true,
                        mxBroadcast: false,
                        mxNet: '',
                        mxAddress: '127.0.0.1', // Unicast an sich selbst statt Multicast
                        mxPort: 47711,
                    },
                });
                await harness.startAdapterAndWait(true);
            });
            after(() => mock && mock.close());

            it('verbindet, legt Objekte an und schickt die Anfangswerte', async function () {
                this.timeout(20000);
                await until(async () => (await get('a1b2c3.info.connected')) === true);
                await until(async () => (await get('info.connection')) === true, 3000);
                expect(await get('a1b2c3.info.version')).to.equal('0.6.1');
                expect(await get('a1b2c3.info.datapoints')).to.equal(2);
                await until(async () => mock.values['0_userdata.0.temp'] === '21.5');
                expect(mock.values['0_userdata.0.licht']).to.equal('true');
                const dev = await harness.objects.getObjectAsync(`${NS}.a1b2c3`);
                expect(dev.common.name).to.equal('Flur');
                const pg = await harness.objects.getObjectAsync(`${NS}.a1b2c3.control.page`);
                expect(pg.common.states['1']).to.equal('Heizung');
                await until(async () => (await get('a1b2c3.relays.1')) === false);
                await until(async () => (await get('a1b2c3.info.temperature')) === 45.2);
                expect(await get('a1b2c3.info.updateAvailable')).to.equal(true);
            });

            it('Wertänderung geht sofort ans Panel', async function () {
                this.timeout(10000);
                await harness.states.setStateAsync('0_userdata.0.temp', { val: 22, ack: true });
                await until(async () => mock.values['0_userdata.0.temp'] === '22');
            });

            it('Bedienung am Panel setzt den Datenpunkt mit passendem Typ', async function () {
                this.timeout(10000);
                mock.press('0_userdata.0.licht', 'false');
                await until(async () => {
                    const s = await getS('0_userdata.0.licht');
                    return s && s.val === false && s.ack === false;
                });
                mock.press('0_userdata.0.temp', '35,5');
                await until(async () => {
                    const s = await getS('0_userdata.0.temp');
                    return s && s.val === 30;
                });
            });

            it('Steuerung: Seite, Bildschirm, Helligkeit, Relais', async function () {
                this.timeout(15000);
                await set('a1b2c3.control.page', 2);
                await until(async () => (await get('a1b2c3.control.pageName')) === 'Saugroboter');
                await set('a1b2c3.control.screen', false);
                await until(async () => (await get('a1b2c3.control.sleep')) === 2);
                await set('a1b2c3.control.brightness', 40);
                await until(async () => mock.brightness === 40);
                await set('a1b2c3.relays.2', true);
                await until(async () => mock.relays[1] === true);
                await until(async () => (await getS(`${NS}.a1b2c3.relays.2`)).ack === true);
            });

            it('Layoutänderung: neue ID wird abonniert', async function () {
                this.timeout(10000);
                mock.changeLayout(['0_userdata.0.text']);
                await until(async () => (await get('a1b2c3.info.datapoints')) === 1);
                await harness.states.setStateAsync('0_userdata.0.text', { val: 'Hallo', ack: true });
                await until(async () => mock.values['0_userdata.0.text'] === 'Hallo');
                // abbestellt: keine Werte mehr
                mock.values['0_userdata.0.temp'] = 'alt';
                await harness.states.setStateAsync('0_userdata.0.temp', { val: 23, ack: true });
                await wait(500);
                expect(mock.values['0_userdata.0.temp']).to.equal('alt');
            });

            it('Datenpunkt-Suche für den Designer', async function () {
                this.timeout(15000);
                await harness.objects.setObjectAsync('0_userdata.0.wohnen', { type: 'channel', common: { name: 'Wohnzimmer Heizung' }, native: {} });
                await harness.objects.setObjectAsync('0_userdata.0.wohnen.soll', {
                    type: 'state',
                    common: { name: 'Sollwert', type: 'number', role: 'level.temperature', unit: '°C', min: 7, max: 26, read: true, write: true },
                    native: {},
                });
                await harness.objects.setObjectAsync('0_userdata.0.wohnen.modus', {
                    type: 'state',
                    common: { name: 'Modus', type: 'string', role: 'text', read: true, write: true },
                    native: {},
                });
                await harness.objects.setObjectAsync('enum.rooms.wohnzimmer', {
                    type: 'enum',
                    common: { name: { de: 'Wohnzimmer', en: 'Living room' }, members: ['0_userdata.0.wohnen'] },
                    native: {},
                });
                await harness.states.setStateAsync('0_userdata.0.wohnen.soll', { val: 20.5, ack: true });
                const r = await mock.objq('wohnzimmer soll');
                expect(r.raw.startsWith('{"t":"objr","to":3,')).to.equal(true);
                const hit = r.list.find(d => d.id === '0_userdata.0.wohnen.soll');
                expect(hit).to.include({ name: 'Wohnzimmer Heizung · Sollwert', room: 'Wohnzimmer', type: 'number', unit: '°C', min: 7, max: 26, val: 20.5 });
                expect(r.rooms).to.include('Wohnzimmer');
                // nur passende: Zahl und beschreibbar
                const r2 = await mock.objq('wohnzimmer', { type: 'number', write: true });
                expect(r2.list.map(d => d.id)).to.include('0_userdata.0.wohnen.soll').and.not.include('0_userdata.0.wohnen.modus');
            });

            it('Patsch-Geste setzt control.palm kurz auf true', async function () {
                this.timeout(10000);
                mock.palm();
                await until(async () => (await get('a1b2c3.control.palm')) === true, 3000);
                await until(async () => (await get('a1b2c3.control.palm')) === false, 3000);
                expect(await get('a1b2c3.info.lastPalm')).to.be.a('number');
            });

            it('Matrix-Regen: matrix.active startet/stoppt, Start eines Geräts wird gemeldet', async function () {
                this.timeout(15000);
                expect(await get('matrix.speed')).to.equal(100);
                await set('matrix.duration', 0);
                await until(async () => (await getS(`${NS}.matrix.duration`)).ack === true, 3000);
                await set('matrix.active', true);
                await until(async () => {
                    const s = await getS(`${NS}.matrix.active`);
                    return s && s.val === true && s.ack === true;
                }, 3000);
                expect(await get('matrix.source')).to.equal('ioBroker');
                await set('matrix.active', false);
                await until(async () => {
                    const s = await getS(`${NS}.matrix.active`);
                    return s && s.val === false && s.ack === true;
                }, 3000);
                // ein Gerät startet und stoppt
                const sock = dgram.createSocket('udp4');
                const send = o =>
                    new Promise(r =>
                        sock.send(Buffer.from(JSON.stringify({ p: 'mx', v: 1, ...o })), 47711, '127.0.0.1', () => r(undefined)),
                    );
                await send({ cmd: 'hello', src: 'bedienteil', kind: 'bedienteil', grp: '*', ver: '2.3.0' });
                await send({ cmd: 'start', id: 'c0ffee01', t0: Date.now() + 500, dur: 0, seed: 7, src: 'bedienteil' });
                await until(async () => (await get('matrix.active')) === true, 3000);
                expect(await get('matrix.source')).to.equal('bedienteil');
                expect(JSON.parse(await get('matrix.devices')).map(d => d.src)).to.include('bedienteil');
                await send({ cmd: 'stop', id: 'andere1', fade: 500 }); // fremder Durchlauf: nichts
                await wait(300);
                expect(await get('matrix.active')).to.equal(true);
                await send({ cmd: 'stop', id: 'c0ffee01', fade: 500 });
                await until(async () => (await get('matrix.active')) === false, 3000);
                sock.close();
            });

            it('Verbindungstest aus der Admin-Oberfläche', async function () {
                this.timeout(15000);
                const ask = (cmd, msg) => new Promise(r => harness.sendTo(NS, cmd, msg, r));
                const ok = await ask('test', { host: `127.0.0.1:${mock.httpPort}`, apiKey: 'geheim' });
                expect(ok.result).to.match(/Verbindung OK: Wandpanel Flur/);
                const bad = await ask('test', { host: `127.0.0.1:${mock.httpPort}`, apiKey: 'falsch' });
                expect(bad.error).to.match(/API-Schlüssel/);
            });

            it('Panel weg -> getrennt, danach wieder verbunden', async function () {
                this.timeout(30000);
                mock.dropClients();
                await until(async () => (await get('a1b2c3.info.connected')) === false, 5000);
                await until(async () => (await get('a1b2c3.info.connected')) === true, 15000);
                await until(async () => (await get('info.connection')) === true, 3000);
            });
        });
    },
});
