'use strict';

const dgram = require('dgram');
const { expect } = require('chai');
const { MatrixSync, mxHash, cleanParams } = require('./matrix');

const wait = ms => new Promise(r => setTimeout(r, ms));

/**
 * Hilfs-„Gerät“: lauscht auf einem Port und sammelt Pakete
 *
 * @param {number} port Port
 */
function listener(port) {
    const s = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    /** @type {any[]} */
    const got = [];
    s.on('message', b => got.push(JSON.parse(b.toString())));
    return new Promise(res => s.bind(port, '127.0.0.1', () => res({ s, got })));
}

describe('Matrix-Sync', function () {
    this.timeout(10000);

    it('Hash liefert die Prüfwerte aus dem Protokoll', () => {
        expect(mxHash(1, 2, 3, 4)).to.equal(2399904952);
        expect(mxHash(2864434397, 31, 1000, 3)).to.equal(2757036628);
    });

    it('begrenzt Parameter auf die erlaubten Bereiche', () => {
        expect(cleanParams({ dur: -5, spd: 1000, dens: 0, col: 'ff0000', txt: 'ÄÖÜäöüßÄÖÜäöüßÄÖÜäöüß' })).to.deep.equal({
            dur: 0,
            spd: 400,
            dens: 1,
            col: '#ff0000',
            txt: 'ÄÖÜäöüßÄÖÜäöüßÄÖ', // 16 Zeichen à 2 Byte = 32 Byte
            grp: '*',
        });
        expect(cleanParams({ col: 'grün' }).col).to.equal('#00ff41');
        expect(cleanParams({ grp: 'rack' }).grp).to.equal('rack');
        expect(cleanParams({ grp: 'zu lang für eine gruppe' }).grp).to.equal('*');
        expect(cleanParams({}).dur).to.equal(60);
    });

    describe('über UDP (Unicast an 127.0.0.1)', () => {
        const PORT = 47701;
        /** @type {MatrixSync} */
        let mx;
        let dev;

        before(async () => {
            // Adapter sendet an einen anderen Port als er selbst lauscht: dort sitzt das Testgerät
            dev = await listener(PORT + 1);
            mx = new MatrixSync({ address: '127.0.0.1', port: PORT, src: 'iobroker.test.0', ver: '0.3.0', repeatMs: 30 });
            await mx.start();
            mx.port = PORT + 1; // Senden an das Testgerät
        });
        after(() => {
            mx.stop();
            dev.s.close();
        });

        it('sendet start dreimal mit gleicher id und gültigen Feldern', async () => {
            dev.got.length = 0;
            const o = mx.sendStart({ dur: 30, spd: 150, dens: 40, col: '#FF8800', txt: 'Hallo' });
            await wait(200);
            const st = dev.got.filter(p => p.cmd === 'start');
            expect(st).to.have.length(3);
            expect(new Set(st.map(p => p.id)).size).to.equal(1);
            const p = st[0];
            expect(p).to.include({ p: 'mx', v: 1, dur: 30, spd: 150, dens: 40, col: '#ff8800', txt: 'Hallo', grp: '*' });
            expect(p.id).to.match(/^[0-9a-f]{8}$/);
            expect(p.seed).to.be.a('number').and.to.be.at.least(0).and.below(2 ** 32);
            expect(p.t0 - Date.now()).to.be.within(100, 600);
            expect(p.src).to.equal('iobroker.test.0');
            expect(o.id).to.equal(p.id);
            expect(Buffer.byteLength(JSON.stringify(p))).to.be.below(513);
        });

        it('sendet stop mit id und fade', async () => {
            dev.got.length = 0;
            mx.sendStop('7f3a91c2', 2000);
            await wait(200);
            const sp = dev.got.filter(p => p.cmd === 'stop');
            expect(sp).to.have.length(3);
            expect(sp[0]).to.include({ id: '7f3a91c2', fade: 2000 });
        });

        it('meldet empfangenes start nur einmal (Wiederholungen) und ignoriert fremde Netze', async () => {
            const starts = [];
            mx.on('start', o => starts.push(o));
            const s = dgram.createSocket('udp4');
            const send = o => new Promise(r => s.send(Buffer.from(JSON.stringify(o)), PORT, '127.0.0.1', () => r(undefined)));
            const pk = { p: 'mx', v: 1, cmd: 'start', id: 'aabbccdd', t0: Date.now() + 500, dur: 10, seed: 1, src: 'bedienteil' };
            await send(pk);
            await send(pk);
            await send(pk);
            await send({ ...pk, id: '11223344', net: 'test' }); // anderes Netz
            await send({ ...pk, id: '55667788', p: 'xx' }); // anderes Protokoll
            await send({ ...pk, id: '99aabbcc', v: 2 }); // andere Version
            await wait(150);
            s.close();
            expect(starts.map(o => o.id)).to.deep.equal(['aabbccdd']);
        });

        it('merkt sich Teilnehmer aus hello', async () => {
            const s = dgram.createSocket('udp4');
            const hello = { p: 'mx', v: 1, cmd: 'hello', src: 'statusdisplay-2', kind: 'statusdisplay', grp: 'rack', ver: '1.4.0' };
            await new Promise(r => s.send(Buffer.from(JSON.stringify(hello)), PORT, '127.0.0.1', () => r(undefined)));
            await wait(100);
            s.close();
            const l = mx.peerList();
            expect(l).to.have.length(1);
            expect(l[0]).to.include({ src: 'statusdisplay-2', kind: 'statusdisplay', grp: 'rack', ver: '1.4.0', ip: '127.0.0.1' });
        });

        it('ignoriert das Echo eigener Pakete', async () => {
            const starts = [];
            const h = o => starts.push(o);
            mx.on('start', h);
            mx.port = PORT; // an sich selbst senden
            mx.sendStart({ dur: 5 });
            await wait(200);
            mx.port = PORT + 1;
            mx.off('start', h);
            expect(starts).to.have.length(0);
        });
    });
});
