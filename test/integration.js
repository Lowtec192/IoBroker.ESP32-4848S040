'use strict';

const fs = require('node:fs');
const path = require('path');
const { expect } = require('chai');
const { tests } = require('@iobroker/testing');
const dgram = require('dgram');
const { createMockPanel } = require('./lib/mockPanel');
const { createMockDisplay } = require('./lib/mockDisplay');
const http = require('node:http');
const { createHash } = require('node:crypto');
const jpeg = require('jpeg-js');

/** einfarbiges JPEG */
function jpg(w, h) {
    return Buffer.from(jpeg.encode({ data: Buffer.alloc(w * h * 4, 120), width: w, height: h }, 90).data);
}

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
            let harness, mock, disp, dispPort, panda, fresh, gh, fwBin;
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
                panda = await createMockPanel({
                    store: true,
                    apiKey: 'geheim',
                    serial: 'beef01',
                    name: 'Küche',
                    board: 'pandatouch',
                    w: 800,
                    h: 480,
                    colsMax: 8,
                    ids: ['0_userdata.0.temp', '0_userdata.0.licht'],
                    layout: {
                        grid: { cols: 8, rows: 4 },
                        pages: [
                            {
                                tiles: [
                                    { type: 'value', state: '0_userdata.0.text' },
                                    { type: 'chart', state: '0_userdata.0.temp', lines: [{ state: '0_userdata.0.licht' }, { state: 'relay:1' }] },
                                ],
                            },
                        ],
                    },
                    files: {
                        '/layout.json': { data: Buffer.from('{"grid":{"cols":8}}'), t: 1800000000 },
                        '/icons/küche.a8': { data: Buffer.alloc(1600, 7), t: 1800000000 },
                        '/bg.rgb565': { data: Buffer.alloc(800 * 480 * 2, 3), t: 1800000000 },
                    },
                    picsum: jpg(800, 480),
                }).listen();
                fresh = await createMockPanel({ store: true, apiKey: 'geheim', serial: 'beef02', name: 'Neu', board: 'pandatouch', colsMax: 8, fresh: true, ids: [] }).listen();
                // nachgebildete Release-Auskunft
                fwBin = Buffer.alloc(300000, 1);
                fwBin[0] = 0xe9;
                gh = http.createServer((req, res) => {
                    if (req.url === '/latest') {
                        const base = `http://127.0.0.1:${gh.address().port}`;
                        res.setHeader('Content-Type', 'application/json');
                        res.end(
                            JSON.stringify({
                                tag_name: 'v0.20.0',
                                body: 'Neues',
                                assets: [
                                    { name: 'PandaTouch-0.20.0.bin', browser_download_url: `${base}/bin`, size: fwBin.length, digest: `sha256:${createHash('sha256').update(fwBin).digest('hex')}` },
                                ],
                            }),
                        );
                    } else {
                        res.end(fwBin);
                    }
                });
                await new Promise(r => gh.listen(0, '127.0.0.1', () => r(undefined)));
                disp = createMockDisplay({ user: 'admin', pass: 'geheim123' });
                dispPort = await disp.listen();
                await disp.listenWs();
                harness = getHarness();
                // Datenbank eines früheren Testlaufs
                fs.rmSync(path.join(harness.testDir, 'iobroker-data', NS), { recursive: true, force: true });
                fs.rmSync(path.join(harness.testDir, 'iobroker-data', 'files', NS), { recursive: true, force: true });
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
                            { enabled: true, type: 'wandpanel', name: 'Küche', host: `127.0.0.1:${panda.httpPort}`, apiKey: '', wsPort: panda.wsPort },
                            { enabled: true, type: 'wandpanel', name: '', host: `127.0.0.1:${fresh.httpPort}`, apiKey: '', wsPort: fresh.wsPort },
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
                        fwApi: `http://127.0.0.1:${gh.address().port}/latest`,
                    },
                });
                await harness.startAdapterAndWait(true);
            });
            after(async () => {
                for (const p of [panda, fresh]) {
                    if (p) {
                        await p.close();
                    }
                }
                if (gh) {
                    gh.close();
                }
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

            const ask = (cmd, msg) => new Promise(r => harness.sendTo(NS, cmd, msg, r));

            it('Speicher: Verläufe der Diagramm-Kacheln werden aufgezeichnet', async function () {
                this.timeout(20000);
                await until(async () => (await get('beef01.info.connected')) === true);
                expect(await get('beef01.info.board')).to.equal('BigTreeTech Panda Touch');
                await until(async () => {
                    const o = await harness.objects.getObjectAsync('0_userdata.0.licht');
                    return !!(o.common.custom && o.common.custom[NS]);
                });
                const t = await harness.objects.getObjectAsync('0_userdata.0.temp');
                expect(t.common.custom[NS]).to.include({ enabled: true, mode: 'interval' });
                expect(t.common).to.include({ min: 4, max: 30 }); // Rest des Objekts bleibt
                expect((await harness.objects.getObjectAsync('0_userdata.0.licht')).common.custom[NS].mode).to.equal('change');
                expect((await harness.objects.getObjectAsync('0_userdata.0.text')).common.custom).to.equal(undefined);
                for (const v of [true, false, true]) {
                    await harness.states.setStateAsync('0_userdata.0.licht', { val: v, ack: true });
                    await wait(60);
                }
                await harness.states.setStateAsync('0_userdata.0.temp', { val: 19.5, ack: true });
                await wait(300);
                const r = await ask('getHistory', { id: '0_userdata.0.licht', options: { start: Date.now() - 60000, end: Date.now(), aggregate: 'none' } });
                expect(r.error).to.equal(null);
                expect(r.result.map(x => x.val).slice(-4)).to.deep.equal([true, false, true, true]);
                const h = await panda.ask({ t: 'histq', id: '0_userdata.0.temp', h: 24, n: 96 });
                expect(h.v).to.have.length(96);
                expect(h.v[95]).to.equal(19.5);
                expect(Object.keys(await ask('getEnabledDPs', {}))).to.have.members(['0_userdata.0.temp', '0_userdata.0.licht']);
            });

            it('Speicher: von Hand abgeschaltet bleibt abgeschaltet', async function () {
                this.timeout(15000);
                // so schaltet der Admin am Zahnrad ab
                await harness.objects.extendObjectAsync('0_userdata.0.licht', { common: { custom: { [NS]: null } } });
                await until(async () => !Object.keys(await ask('getEnabledDPs', {})).includes('0_userdata.0.licht'));
                panda.changeLayout(['0_userdata.0.temp', '0_userdata.0.licht']);
                await wait(800);
                expect(Object.keys(await ask('getEnabledDPs', {}))).to.deep.equal(['0_userdata.0.temp']);
                // die Kachel bekommt ihre Werte trotzdem weiter
                await harness.states.setStateAsync('0_userdata.0.licht', { val: false, ack: true });
                await until(async () => panda.values['0_userdata.0.licht'] === 'false');
                // über die Nachricht wieder einschalten
                expect(await ask('enableHistory', { id: '0_userdata.0.licht' })).to.deep.equal({ success: true });
                expect(Object.keys(await ask('getEnabledDPs', {}))).to.have.length(2);
            });

            it('Speicher: Sicherung auf Knopfdruck, unverändert nur einmal, Passwörter verschlüsselt', async function () {
                this.timeout(20000);
                await set('beef01.control.backup', true);
                await until(async () => Number(await get('beef01.info.lastBackup')) > 0);
                const l = await panda.ask({ t: 'iobq', cmd: 'backups' });
                expect(l.list).to.have.length(1);
                expect(l.list[0]).to.include({ serial: 'beef01', name: 'Küche', board: 'pandatouch', files: 3, secrets: true, same: true });
                // automatische Sicherung nach einer Meldung des Panels: nichts geändert -> keine zweite
                const before = panda.rest.filter(x => x.url.startsWith('/api/files/get')).length;
                panda.emit({ t: 'bak' });
                await wait(4500);
                expect((await panda.ask({ t: 'iobq', cmd: 'backups' })).list).to.have.length(1);
                expect(panda.rest.filter(x => x.url.startsWith('/api/files/get')).length).to.equal(before); // Dateien nicht neu geladen
                // geänderte Helligkeit -> neue Sicherung
                panda.settings.brightness = 55;
                panda.emit({ t: 'bak' });
                await until(async () => (await panda.ask({ t: 'iobq', cmd: 'backups' })).list.length === 2);
                const html = await ask('backupHtml', {});
                expect(html).to.match(/Küche/).and.match(/verschlüsselt/);
                const dir = path.join(harness.testDir, 'iobroker-data', NS);
                const all = ['wandpanel.db', 'wandpanel.db-wal']
                    .map(f => fs.readFileSync(path.join(dir, f)).toString('latin1'))
                    .join('');
                expect(all.includes('beef01')).to.equal(true);
                expect(all.includes('web-geheim')).to.equal(false);
                expect(all.includes('wlan-geheim')).to.equal(false);
            });

            it('Speicher: frisches Panel übernimmt die Sicherung, ohne WLAN und Namen', async function () {
                this.timeout(20000);
                fresh.files['/alt.txt'] = { data: Buffer.from('weg damit'), t: 0 };
                fresh.dropClients(); // neu verbinden: Angebot kommt bei der Anmeldung
                await until(async () => fresh.received.some(m => m.t === 'bakoffer'), 12000);
                const of = fresh.received.filter(m => m.t === 'bakoffer').pop();
                expect(of).to.include({ name: 'Küche', same: false });
                fresh.emit({ t: 'bakrestore', id: of.id });
                await until(async () => fresh.restarts === 1);
                expect(Object.keys(fresh.files).sort()).to.deep.equal(['/bg.rgb565', '/icons/küche.a8', '/layout.json']);
                expect(fresh.files['/bg.rgb565'].data.equals(panda.files['/bg.rgb565'].data)).to.equal(true);
                expect(fresh.posted).to.include({ brightness: 55, webPass: 'web-geheim', menuPin: '1234', pclkMHz: 15 });
                expect(fresh.posted).to.not.have.any.keys('ssid', 'wifiPass', 'name', 'hostname');
                expect(fresh.received.filter(m => m.t === 'progress').pop().pct).to.equal(100);
            });

            it('Speicher: Sicherung des Panda Touch passt nicht auf ein kleineres Raster', async function () {
                this.timeout(15000);
                fresh.board = '4848s040';
                fresh.colsMax = 6;
                const id = (await ask('backupList', {}))[0].value;
                const r = await ask('backupRestore', { serial: 'beef02', id });
                expect(r.error).to.match(/8 Spalten/);
                expect(fresh.restarts).to.equal(1);
                const d = await ask('backupDelete', { id });
                expect(d.result).to.match(/gelöscht/);
                expect(await ask('backupList', {})).to.have.length(1);
            });

            it('Speicher: Diashow in Bildschirmgröße, picsum-Bild speichern', async function () {
                this.timeout(25000);
                panda.emit({ t: 'slideq', w: 800, h: 480, shuffle: true });
                await until(async () => panda.received.some(m => m.t === 'slide' && m.none));
                const r = await panda.ask({ t: 'iobq', cmd: 'picsave', id: '237' });
                expect(r.msg).to.match(/picsum-237\.jpg/);
                await until(async () => panda.offer && panda.offer.slides === 1);
                expect(await ask('slidesHtml', {})).to.match(/1 Bild für die Panels/).and.match(/<li>picsum-237\.jpg<\/li>/);
                fresh.emit({ t: 'slideq', w: 480, h: 480 });
                await until(async () => fresh.slides.length === 1);
                const d = jpeg.decode(fresh.slides[0]);
                expect([d.width, d.height]).to.deep.equal([480, 480]);
            });

            it('Bild-Kachel: Adresse, data:-URL, Datei, Fehler, gleiches Bild nur einmal', async function () {
                this.timeout(25000);
                const { PNG } = require('pngjs');
                const pic = (w, h, a) => {
                    const p = new PNG({ width: w, height: h });
                    for (let i = 0; i < p.data.length; i += 4) {
                        p.data.set([255, 0, 0, i % 8 ? a : 255], i);
                    }
                    return PNG.sync.write(p);
                };
                let hits = 0;
                const srv = require('node:http').createServer((q, r) => {
                    hits++;
                    if (q.url !== '/bild.png') {
                        r.statusCode = 404;
                        return r.end();
                    }
                    r.end(pic(300, 150, 0));
                });
                await new Promise(res => srv.listen(0, '127.0.0.1', () => res(undefined)));
                const port = /** @type {any} */ (srv.address()).port;
                const id = '0_userdata.0.bild';
                const set = (val, ms) => new Promise(res => harness.states.setState(id, { val, ack: true }, () => setTimeout(res, ms || 300)));
                try {
                    await harness.objects.setObjectAsync(id, {
                        type: 'state',
                        common: { name: 'Bild', type: 'string', role: 'url', read: true, write: true },
                        native: {},
                    });
                    expect(panda.offer.img).to.equal(true);
                    await set(`http://127.0.0.1:${port}/bild.png`);
                    panda.ids = [...panda.ids, id];
                    panda.emit({ t: 'ids', ids: panda.ids, titles: panda.titles });
                    await until(async () => panda.values[id]);
                    panda.emit({ t: 'imgq', n: 1, id, w: 200, h: 200, fit: 'contain' });
                    await until(async () => panda.tileImgs.length === 1);
                    const a = panda.tileImgs[0];
                    expect(a.magic).to.equal('WPI1');
                    expect([a.n, a.w, a.h, a.cf, a.data.length]).to.deep.equal(['1', '200', '100', '565a8', 200 * 100 * 3]);
                    panda.emit({ t: 'imgq', n: 2, id, w: 200, h: 200, fit: 'contain', tag: a.tag });
                    await until(async () => panda.received.some(m => m.t === 'img' && m.n === 2 && m.same));
                    expect(panda.tileImgs.length).to.equal(1);
                    // gleicher Wert noch einmal geschrieben
                    await set(`http://127.0.0.1:${port}/bild.png`);
                    await until(async () => panda.received.some(m => m.t === 'img' && m.new && m.id === id));
                    // data:-URL kommt nur gekürzt als Wert an
                    const big = `data:image/png;base64,${pic(260, 260, 255).toString('base64')}${' '.repeat(20000)}`;
                    await set(big);
                    await until(async () => String(panda.values[id]).startsWith('data:image/png'));
                    expect(panda.values[id].length).to.be.below(300);
                    panda.emit({ t: 'imgq', n: 3, id, w: 200, h: 180, fit: 'cover' });
                    await until(async () => panda.tileImgs.length === 2);
                    expect(panda.tileImgs[1].cf).to.equal('jpg');
                    expect([panda.tileImgs[1].w, panda.tileImgs[1].h]).to.deep.equal(['200', '180']);
                    expect(jpeg.decode(panda.tileImgs[1].data).width).to.equal(200);
                    const t = await panda.ask({ t: 'iobq', cmd: 'tileimg', id, w: 232, h: 208, fit: 'cover', bg: '#262a33' });
                    expect(jpeg.decode(Buffer.from(t.img, 'base64')).width).to.equal(232);
                    await set(`http://127.0.0.1:${port}/weg.png`);
                    panda.emit({ t: 'imgq', n: 4, id, w: 200, h: 180 });
                    await until(async () => panda.received.some(m => m.t === 'img' && m.n === 4 && /404/.test(m.error)));
                    await set('');
                    panda.emit({ t: 'imgq', n: 5, id, w: 200, h: 180 });
                    await until(async () => panda.received.some(m => m.t === 'img' && m.n === 5 && m.none));
                    expect(hits).to.equal(3);
                } finally {
                    srv.close();
                }
            });

            it('Speicher: Hintergrundbild aus ioBroker wählen', async function () {
                this.timeout(25000);
                const l = await panda.ask({ t: 'iobq', cmd: 'images', q: 'PICSUM' });
                expect(l.total).to.equal(1);
                expect(l.list[0].name).to.equal('picsum-237.jpg');
                expect((await panda.ask({ t: 'iobq', cmd: 'images', q: 'gibtsnicht' })).list).to.deep.equal([]);
                const key = l.list[0].key;
                const t = await panda.ask({ t: 'iobq', cmd: 'thumb', key, w: 160, h: 96 });
                expect(jpeg.decode(Buffer.from(t.img, 'base64')).width).to.equal(160);
                expect((await panda.ask({ t: 'iobq', cmd: 'bgset', key, dark: 30 })).msg).to.match(/übernommen/);
                expect((await panda.ask({ t: 'iobq', cmd: 'bgset', key, page: 'kueche' })).msg).to.match(/übernommen/);
                expect(panda.bgs.map(b => [b.url, b.data.length])).to.deep.equal([
                    ['/api/bg', 800 * 480 * 2],
                    ['/api/bgs/kueche', 800 * 480 * 2],
                ]);
                expect((await panda.ask({ t: 'iobq', cmd: 'bgset', key, page: '../x' })).error).to.match(/ungültig/);
                expect((await panda.ask({ t: 'iobq', cmd: 'bgset', key: 'weg' })).error).to.match(/nicht mehr/);
            });

            it('Speicher: Firmware aus dem Release, vom Adapter geliefert', async function () {
                this.timeout(20000);
                await until(async () => panda.offer && panda.offer.fw && panda.offer.fw.version === '0.20.0');
                await until(async () => (await get('beef01.info.updateAvailable')) === true);   // wird nach dem Angebot geschrieben
                await until(async () => (await get('beef01.info.latestVersion')) === '0.20.0');
                panda.emit({ t: 'fwq' });
                await until(async () => panda.updates.length === 1);
                expect(panda.updates[0].name).to.equal('PandaTouch-0.20.0.bin');
                expect(panda.updates[0].size).to.equal(fwBin.length);
                expect(panda.updates[0].data.equals(fwBin)).to.equal(true);
            });

            it('Speicher: Ereignisprotokoll', async function () {
                this.timeout(10000);
                panda.emit({ t: 'ev', list: [{ t: Date.now() - 1000, m: 'Start Wandpanel' }, { t: Date.now(), m: 'Bedienung: <b>licht</b> = 100%' }] });
                await until(async () => (await get('beef01.info.lastEvent')) === 'Bedienung: <b>licht</b> = 100%');
                const all = await ask('logHtml', { serial: '*', days: 1, text: '' });
                expect(all).to.match(/Start Wandpanel/).and.match(/&lt;b&gt;licht/).and.not.match(/<b>licht/);
                expect(await ask('logHtml', { serial: 'beef01', days: 1, text: '100%' })).to.not.match(/Start Wandpanel/);
                expect(await ask('logHtml', { serial: 'beef02', days: 1 })).to.match(/Keine Ereignisse/);
                expect(await ask('dbHtml', {})).to.match(/0_userdata\.0\.temp/);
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
