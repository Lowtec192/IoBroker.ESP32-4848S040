'use strict';

const path = require('path');
const { expect } = require('chai');
const { tests } = require('@iobroker/testing');
const dgram = require('dgram');
const { createMockPanel } = require('./lib/mockPanel');
const { createMockDisplay } = require('./lib/mockDisplay');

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
            let harness, mock, disp, dispPort;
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
                disp = createMockDisplay({ user: 'admin', pass: 'geheim123' });
                dispPort = await disp.listen();
                await disp.listenWs();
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
                            {
                                enabled: true,
                                type: 'auto',
                                name: '',
                                host: `127.0.0.1:${dispPort}`,
                                apiKey: '',
                                user: 'admin',
                                password: 'geheim123',
                                wsPort: disp.wsPort,
                            },
                        ],
                        sdInterval: 30, // lang: Änderungen müssen per poke kommen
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
            after(async () => {
                if (mock) {
                    await mock.close();
                }
                if (disp) {
                    await disp.close();
                }
            });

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

            it('Statusdisplay: erkannt, Grundgerüst und Kanäle unter der Seriennummer', async function () {
                this.timeout(20000);
                await until(async () => (await get('c0ffee.info.connected')) === true);
                expect(await get('c0ffee.info.type')).to.equal('statusdisplay');
                expect(await get('a1b2c3.info.type')).to.equal('wandpanel');
                expect(await get('c0ffee.info.version')).to.equal('3.35');
                expect(await get('c0ffee.info.name')).to.equal('statusdisplay');
                expect(await get('c0ffee.info.heapFree')).to.equal(146);
                expect(await get('c0ffee.info.board')).to.equal('XIAO ESP32-C6');
                expect(await get('c0ffee.info.updateAvailable')).to.equal(true);
                expect(await get('c0ffee.display.mode')).to.equal('auto');
                expect(await get('c0ffee.display.brightness')).to.equal(6);
                expect(await get('c0ffee.control.brightness')).to.equal(40);
                expect(await get('c0ffee.weather.temperature')).to.equal(3.4);
                expect(await get('c0ffee.alerts.count')).to.equal(1);
                expect(await get('c0ffee.slaves.B7C8D9.name')).to.equal('Flur');
                expect(await get('c0ffee.printers.am8_heavy.progress')).to.equal(25);
                const dev = await harness.objects.getObjectAsync(`${NS}.c0ffee`);
                expect(dev.type).to.equal('device');
                expect(dev.native.type).to.equal('statusdisplay');
                await until(async () => (await get('info.connection')) === true, 3000);
            });

            it('Statusdisplay: WebSocket mit Benutzer/Passwort, Werte für die Dienste', async function () {
                this.timeout(15000);
                await until(async () => (await get('c0ffee.info.websocket')) === true);
                const hello = disp.ws.received.find(m => m.t === 'hello');
                expect(hello).to.include({ role: 'adapter', user: 'admin', pass: 'geheim123' });
                expect(await get('c0ffee.info.datapoints')).to.equal(1);
                await until(async () => disp.ws.values['0_userdata.0.temp'] !== undefined);
                await harness.states.setStateAsync('0_userdata.0.temp', { val: 19.5, ack: true });
                await until(async () => disp.ws.values['0_userdata.0.temp'] === '19.5');
                disp.changeIds(['0_userdata.0.temp', '0_userdata.0.licht']);
                await until(async () => (await get('c0ffee.info.datapoints')) === 2);
                await until(async () => disp.ws.values['0_userdata.0.licht'] !== undefined);
            });

            it('Statusdisplay: Taster setzt Datenpunkt, Suche, poke', async function () {
                this.timeout(15000);
                await harness.states.setStateAsync('0_userdata.0.licht', { val: false, ack: true });
                disp.press('0_userdata.0.licht', 'true');
                await until(async () => {
                    const s = await getS('0_userdata.0.licht');
                    return s && s.val === true && s.ack === false;
                });
                const r = await disp.objq('licht', { type: 'boolean', write: true });
                expect(r.raw.startsWith('{"t":"objr","to":2,')).to.equal(true);
                expect(r.list.map(d => d.id)).to.include('0_userdata.0.licht');
                expect(r.raw.length).to.be.below(7000);
                disp.state.mode = 'news';
                disp.poke();
                await until(async () => (await get('c0ffee.display.mode')) === 'news', 3000);
            });

            it('Statusdisplay: Befehle über die Datenpunkte', async function () {
                this.timeout(15000);
                await set('c0ffee.display.mode', 'clock');
                await until(async () => disp.state.mode === 'clock');
                await until(async () => (await getS(`${NS}.c0ffee.display.mode`)).ack === true, 3000);
                await set('c0ffee.control.brightness', 100);
                await until(async () => disp.state.brightness === 15);
                expect(disp.state.bright_auto).to.equal(false);
                await until(async () => (await get('c0ffee.display.brightness')) === 15, 3000);
                await set('c0ffee.text.prio', 'Hallo Rack');
                await until(async () => disp.state.prio === 'Hallo Rack');
                await set('c0ffee.slaves.B7C8D9.prio', 'nur Flur');
                await until(async () => disp.state.slaves[0].prio === 'nur Flur');
                await set('c0ffee.timer.start', '5m');
                await until(async () => disp.state.timer && disp.state.timer.duration === 300);
                await set('c0ffee.display.scrollSpeed', 500); // wird begrenzt
                await until(async () => disp.state.scroll_ms === 120);
                await set('c0ffee.alerts.beep', 'gibtsnicht');
                await until(async () => /unbekannter Ton/.test(String(await get('c0ffee.info.lastError'))), 3000);
            });

            it('Übernahme aus dem alten Adapter statusdisplay', async function () {
                this.timeout(20000);
                await harness.objects.setObjectAsync('system.adapter.statusdisplay.0', {
                    type: 'instance',
                    common: { name: 'statusdisplay', enabled: false },
                    native: {
                        host: `127.0.0.1:${dispPort}`,
                        apiKey: '',
                        user: 'admin',
                        password: '',
                        services: [
                            { enabled: true, state: '0_userdata.0.temp', service: 'temp', mode: 'value' },
                            { enabled: true, state: '0_userdata.0.server', service: 'server', mode: 'status' },
                            { enabled: true, state: '0_userdata.0.x', service: 'gibtsnicht', mode: 'auto' },
                        ],
                    },
                });
                const ask = (cmd, msg) => new Promise(r => harness.sendTo(NS, cmd, msg, r));
                // ohne Passwort (alter Adapter gibt es nicht heraus): Zeile kommt, Zuordnung scheitert an der Anmeldung
                const r1 = await ask('importStatusdisplay', { panels: [] });
                expect(r1.native.panels).to.have.length(1);
                expect(r1.native.panels[0]).to.include({ type: 'statusdisplay', host: `127.0.0.1:${dispPort}`, user: 'admin' });
                expect(r1.result).to.match(/Anmeldung/);
                // mit Passwort in der Zeile: Zuordnung landet im Display
                const rows = [{ ...r1.native.panels[0], password: 'geheim123' }];
                const r2 = await ask('importStatusdisplay', { panels: rows });
                expect(r2.native).to.equal(undefined);
                expect(r2.result).to.match(/2 Zuordnung/).and.match(/gibtsnicht/);
                const temp = disp.svcCfg.services.find(x => x.key === 'temp');
                expect(temp).to.include({ iob: '0_userdata.0.temp', iob_mode: 'value' });
                expect(disp.svcCfg.services.find(x => x.key === 'server')).to.include({ iob_mode: 'status' });
            });

            it('Verbindungstest aus der Admin-Oberfläche', async function () {
                this.timeout(15000);
                const ask = (cmd, msg) => new Promise(r => harness.sendTo(NS, cmd, msg, r));
                const ok = await ask('test', { host: `127.0.0.1:${mock.httpPort}`, apiKey: 'geheim' });
                expect(ok.result).to.match(/Verbindung OK: Wandpanel Flur/);
                const bad = await ask('test', { host: `127.0.0.1:${mock.httpPort}`, apiKey: 'falsch' });
                expect(bad.error).to.match(/API-Schlüssel/);
                const sd = await ask('test', { host: `127.0.0.1:${dispPort}`, user: 'admin', password: 'geheim123' });
                expect(sd.result).to.match(/Verbindung OK: statusdisplay \(Statusdisplay, Firmware 3\.35/);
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
