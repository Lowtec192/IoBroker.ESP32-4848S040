'use strict';

const http = require('node:http');
const { expect } = require('chai');
const { PNG } = require('pngjs');
const jpeg = require('jpeg-js');
const { tileImage } = require('./image');
const { fetchPicture } = require('./pictures');
const { shorten } = require('./convert');

/** halb rot (deckend), halb durchsichtig */
function half(w, h, a = 0) {
    const p = new PNG({ width: w, height: h });
    for (let i = 0; i < w * h; i++) {
        p.data.set(i % w < w / 2 ? [255, 0, 0, 255] : [0, 255, 0, a], i * 4);
    }
    return PNG.sync.write(p);
}
const noFile = async () => {
    throw new Error('keine Datei');
};

describe('Bild-Kachel: umrechnen', () => {
    it('behält Durchsichtiges und lässt die Ränder weg', () => {
        const r = tileImage(half(400, 200), 100, 100, 'contain');
        expect([r.w, r.h, r.cf, r.data.length]).to.deep.equal([100, 50, '565a8', 100 * 50 * 3]);
        expect(r.data.readUInt16LE(0)).to.equal(0xf800);
        expect([r.data[10000], r.data[10000 + 99]]).to.deep.equal([255, 0]);
    });
    it('rechnet die Deckkraft nicht in die Farbe', () => {
        const r = tileImage(half(100, 100, 128), 100, 100, 'contain');
        expect(r.data.readUInt16LE(99 * 2)).to.equal(0x07e0);
        expect(r.data[20000 + 99]).to.equal(128);
    });
    it('füllt die Kachel; große Bilder ohne Durchsichtiges als JPEG, kleine roh', () => {
        const big = tileImage(half(400, 200, 255), 230, 208, 'cover');
        expect([big.w, big.h, big.cf]).to.deep.equal([230, 208, 'jpg']);
        expect(jpeg.decode(big.data).width).to.equal(230);
        const small = tileImage(half(400, 200, 255), 100, 90, 'cover');
        expect([small.cf, small.data.length]).to.deep.equal(['565', 18000]);
    });
    it('Vorschau: JPEG vor der Farbe der Kachel, höchstens 9 kB', () => {
        const r = tileImage(half(400, 400), 232, 232, 'contain', { bg: '#0000ff', maxBytes: 9000 });
        expect(r.data.length).to.be.at.most(9000);
        const d = jpeg.decode(r.data, { useTArray: true });
        const i = (100 * 232 + 200) * 4;
        expect(d.data[i + 2]).to.be.above(240);
        expect(d.data[i]).to.be.below(20);
    });
    it('nennt das Format, das nicht geht', () => {
        expect(() => tileImage(Buffer.from('<?xml version="1.0"?><svg xmlns="x"/>'), 50, 50, '')).to.throw('SVG');
        expect(() => tileImage(Buffer.from('GIF89a......'), 50, 50, '')).to.throw('GIF');
        expect(() => tileImage(Buffer.from('<!DOCTYPE html><html>'), 50, 50, '')).to.throw('Webseite');
        const bomb = Buffer.from(half(2, 2));
        bomb.writeUInt32BE(60000, 16);
        bomb.writeUInt32BE(60000, 20);
        expect(() => tileImage(bomb, 50, 50, '')).to.throw('zu groß');
    });
});

describe('Bild-Kachel: Wert des Datenpunkts', () => {
    it('leer, data:-URL, Base64, Datei', async () => {
        const png = half(40, 40);
        expect(await fetchPicture(null, noFile)).to.equal(null);
        expect(await fetchPicture('  ', noFile)).to.equal(null);
        expect(await fetchPicture(`data:image/png;base64,${png.toString('base64')}`, noFile)).to.deep.equal(png);
        const long = Buffer.alloc(300, 7);
        expect(await fetchPicture(long.toString('base64'), noFile)).to.deep.equal(long);
        const seen = [];
        const read = async (a, n) => (seen.push([a, n]), { file: png });
        expect(await fetchPicture('/vis.0/main/img/a b.png?x=1', read)).to.deep.equal(png);
        expect(seen).to.deep.equal([['vis.0', 'main/img/a b.png']]);
    });
    it('verständliche Fehler', async () => {
        const err = async (v, f = noFile) =>
            fetchPicture(v, f).then(
                () => '',
                e => e.message,
            );
        expect(await err('/vis.0/fehlt.png')).to.match(/gibt es in ioBroker nicht/);
        expect(await err('/vis.0/../../etc/passwd')).to.match(/keine Bildadresse/);
        expect(await err('offen')).to.match(/keine Bildadresse/);
        expect(await err('http://127.0.0.1:1/a.png')).to.match(/nicht erreichbar/);
    });
    it('Anmeldung in der Adresse, Fehlercodes, zu große Dateien', async () => {
        const srv = http.createServer((q, r) => {
            if (q.url === '/gross') {
                r.setHeader('content-length', 20 * 1024 * 1024);
                return r.end();
            }
            if (q.url === '/endlos') {
                const t = setInterval(() => r.write(Buffer.alloc(1024 * 1024)), 1);
                return r.on('close', () => clearInterval(t));
            }
            r.statusCode = q.url === '/fehlt' ? 404 : 200;
            r.end(q.headers.authorization || '');
        });
        await new Promise(res => srv.listen(0, '127.0.0.1', () => res(undefined)));
        const at = `127.0.0.1:${/** @type {any} */ (srv.address()).port}`;
        const err = v => fetchPicture(`http://${at}${v}`, noFile).then(() => '', e => e.message);
        try {
            const b = await fetchPicture(`http://kamera:ge%3Aheim@${at}/`, noFile);
            expect(String(b)).to.equal(`Basic ${Buffer.from('kamera:ge:heim').toString('base64')}`);
            expect(await err('/fehlt')).to.match(/404/);
            expect(await err('/gross')).to.match(/zu groß/);
            expect(await err('/endlos')).to.match(/zu groß/);
        } finally {
            srv.closeAllConnections();
            srv.close();
        }
    });
});

describe('Lange Werte', () => {
    it('gehen gekürzt ans Panel, Änderungen fallen trotzdem auf', () => {
        const a = `data:${'x'.repeat(5000)}`;
        expect(shorten('kurz')).to.equal('kurz');
        expect(shorten(a).length).to.be.below(200);
        expect(shorten(a)).to.not.equal(shorten(`${a}y`));
    });
});
