'use strict';

const { expect } = require('chai');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const jpeg = require('jpeg-js');
const { PNG } = require('pngjs');
const { convert, exifOrientation } = require('./image');
const { Slides } = require('./slides');

/** Bild mit linker Hälfte rot, rechter Hälfte blau; oben links ein grünes Viertel */
function picture(w, h) {
    const data = Buffer.alloc(w * h * 4, 255);
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const i = (y * w + x) * 4;
            const left = x < w / 2,
                top = y < h / 2;
            data[i] = left && !top ? 250 : 0;
            data[i + 1] = left && top ? 250 : 0;
            data[i + 2] = left ? 0 : 250;
        }
    }
    return { data, width: w, height: h };
}
const jpg = (w, h) => Buffer.from(jpeg.encode(picture(w, h), 95).data);
const at = (b, x, y) => {
    const d = jpeg.decode(b, { useTArray: true });
    const i = (Math.round(y * (d.height - 1)) * d.width + Math.round(x * (d.width - 1))) * 4;
    const [r, g, bl] = d.data.subarray(i, i + 3);
    return r > 180 ? 'rot' : g > 180 ? 'grün' : bl > 180 ? 'blau' : r + g + bl < 60 ? 'schwarz' : `${r},${g},${bl}`;
};
/** EXIF-Drehung vorn einsetzen */
function withOrientation(b, n) {
    const tiff = Buffer.from([0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 1, 0x12, 0, 3, 0, 0, 0, 1, 0, n, 0, 0, 0, 0, 0, 0]);
    const body = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
    const len = Buffer.alloc(2);
    len.writeUInt16BE(body.length + 2);
    return Buffer.concat([b.subarray(0, 2), Buffer.from([0xff, 0xe1]), len, body, b.subarray(2)]);
}

describe('Diashow-Bilder', function () {
    this.timeout(20000);

    it('verkleinert auf genau die Bildschirmgröße (beschneiden)', () => {
        const o = convert(jpg(1200, 900), 800, 480, 'cover');
        const d = jpeg.decode(o);
        expect([d.width, d.height]).to.deep.equal([800, 480]);
        expect([at(o, 0.05, 0.05), at(o, 0.05, 0.95), at(o, 0.95, 0.5)]).to.deep.equal(['grün', 'rot', 'blau']);
    });

    it('contain lässt schwarze Ränder', () => {
        const o = convert(jpg(400, 800), 800, 480, 'contain');
        expect([at(o, 0.02, 0.5), at(o, 0.98, 0.5)]).to.deep.equal(['schwarz', 'schwarz']);
        expect(at(o, 0.45, 0.1)).to.equal('grün');
    });

    it('vergrößert kleine Bilder und liest PNG mit Transparenz', () => {
        const p = new PNG({ width: 40, height: 40 });
        picture(40, 40).data.copy(p.data);
        for (let i = 3; i < p.data.length / 2; i += 4) {
            p.data[i] = 0; // obere Hälfte durchsichtig
        }
        const o = convert(PNG.sync.write(p), 480, 480, 'cover');
        expect([at(o, 0.1, 0.2), at(o, 0.1, 0.9), at(o, 0.9, 0.9)]).to.deep.equal(['schwarz', 'rot', 'blau']);
    });

    it('beachtet die EXIF-Drehung', () => {
        // gedreht gespeichert: 6 = beim Anzeigen 90° im Uhrzeigersinn -> grün (oben links) wandert nach oben rechts
        const b = withOrientation(jpg(400, 300), 6);
        expect(exifOrientation(b)).to.equal(6);
        const o = convert(b, 300, 400, 'cover');
        expect([at(o, 0.95, 0.05), at(o, 0.05, 0.05), at(o, 0.5, 0.95)]).to.deep.equal(['grün', 'rot', 'blau']);
        const o3 = convert(withOrientation(jpg(400, 300), 3), 400, 300, 'cover');
        expect([at(o3, 0.95, 0.95), at(o3, 0.95, 0.05), at(o3, 0.05, 0.5)]).to.deep.equal(['grün', 'rot', 'blau']);
        const o8 = convert(withOrientation(jpg(400, 300), 8), 300, 400, 'cover');
        expect([at(o8, 0.05, 0.95), at(o8, 0.95, 0.95), at(o8, 0.5, 0.05)]).to.deep.equal(['grün', 'rot', 'blau']);
    });

    it('Hintergrund als RGB565 mit Abdunkeln', () => {
        const b = convert(jpg(400, 300), 80, 48, 'cover', { raw: true, dark: 50 });
        expect(b.length).to.equal(80 * 48 * 2);
        const px = (x, y) => b.readUInt16LE((y * 80 + x) * 2);
        const blue = px(75, 24);
        expect(blue >> 11).to.be.at.most(1);
        expect(blue & 31).to.be.within(13, 17); // 250 auf die Hälfte, 5 Bit
        expect((px(5, 44) >> 11) & 31).to.be.within(13, 17);
    });

    it('hält die Höchstgröße für Vorschaubilder ein', () => {
        const w = 300,
            h = 300,
            data = Buffer.alloc(w * h * 4);
        for (let i = 0; i < data.length; i++) {
            data[i] = (i * 7919) % 251; // unruhig, lässt sich schlecht packen
        }
        const src = Buffer.from(jpeg.encode({ data, width: w, height: h }, 95).data);
        expect(convert(src, 200, 200, 'cover', { quality: 70 }).length).to.be.above(8000);
        expect(convert(src, 160, 96, 'cover', { quality: 70, maxBytes: 8000 }).length).to.be.at.most(8000);
    });

    it('lehnt anderes ab', () => {
        expect(() => convert(Buffer.from('GIF89a--------'), 10, 10, 'cover')).to.throw(/weder/);
    });

    it('Slides: Reihenfolge, Zwischenspeicher, kaputte Bilder überspringen', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-'));
        const warns = [];
        const files = { 'diashow/a.jpg': jpg(200, 200), 'diashow/kaputt.jpg': Buffer.from('xx'), 'diashow/notiz.txt': Buffer.from('x') };
        fs.mkdirSync(path.join(dir, 'nas', 'urlaub'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'nas', 'urlaub', 'b.JPG'), jpg(100, 50));
        let reads = 0;
        const s = new Slides({
            cache: path.join(dir, 'cache'),
            dir: path.join(dir, 'nas'),
            list: async () => Object.keys(files).map(name => ({ name, size: files[name].length, t: 1 })),
            read: async n => (reads++, files[n]),
            warn: m => warns.push(m),
        });
        expect(await s.scan(true)).to.equal(3);
        for (let i = 0; i < 4; i++) {
            const b = await s.next('p1', 480, 480, i > 1);
            expect(jpeg.decode(b).width).to.equal(480);
        }
        expect(warns).to.have.length(1);
        expect(warns[0]).to.match(/kaputt/);
        expect(reads).to.equal(2); // a.jpg nur einmal umgerechnet, kaputt.jpg einmal versucht
        delete files['diashow/a.jpg'];
        await s.clean();
        expect(fs.readdirSync(path.join(dir, 'cache'))).to.have.length(1);
        delete files['diashow/kaputt.jpg'];
        fs.rmSync(path.join(dir, 'nas', 'urlaub'), { recursive: true });
        await s.scan(true);
        expect(await s.next('p1', 480, 480, false)).to.equal(null);
        fs.rmSync(dir, { recursive: true, force: true });
    });
});
