'use strict';

/**
 * Bilder für Diashow, Hintergrund und Bild-Kacheln verkleinern (JPEG und PNG, reines JavaScript). Läuft als Worker
 * (inWorker), weil das Dekodieren großer Fotos den Adapter sonst für Sekunden blockieren würde.
 * Ergebnis ist ein JPEG, mit {raw: true, dark: 0..80} stattdessen ein Hintergrundbild fürs Panel (RGB565, little
 * endian), mit {tile: true} ein Bild für eine Kachel, siehe tileImage().
 */

const { Worker, parentPort, workerData, isMainThread } = require('node:worker_threads');

/** Bild-Kacheln bis zu dieser Größe gehen unkomprimiert ans Panel, größere als JPEG */
const RAW_PIXELS = 24000;
const MAX_PIXELS = 80e6;

/**
 * Drehung aus den EXIF-Daten eines JPEG
 *
 * @param {Buffer} b JPEG
 * @returns {number} 1–8 (1 = keine)
 */
function exifOrientation(b) {
    let p = 2;
    while (p + 4 < b.length && b[p] === 0xff) {
        const marker = b[p + 1],
            len = b.readUInt16BE(p + 2);
        if (marker === 0xda) {
            break;
        }
        if (marker === 0xe1 && b.toString('latin1', p + 4, p + 10) === 'Exif\0\0') {
            const t = p + 10;
            const le = b.toString('latin1', t, t + 2) === 'II';
            const u16 = o => (o + 2 > b.length ? 0 : le ? b.readUInt16LE(o) : b.readUInt16BE(o));
            const u32 = o => (o + 4 > b.length ? 0 : le ? b.readUInt32LE(o) : b.readUInt32BE(o));
            const ifd = t + u32(t + 4);
            const n = u16(ifd);
            for (let i = 0; i < n && i < 100; i++) {
                const e = ifd + 2 + i * 12;
                if (u16(e) === 0x0112) {
                    const v = u16(e + 8);
                    return v >= 1 && v <= 8 ? v : 1;
                }
            }
            return 1;
        }
        p += 2 + len;
    }
    return 1;
}

/**
 * Was ist es, wenn es weder JPEG noch PNG ist? Für eine verständliche Meldung
 *
 * @param {Buffer} b Inhalt
 * @returns {string} Meldung
 */
function unknownKind(b) {
    const t = b.subarray(0, 300).toString('latin1');
    const kind = t.startsWith('GIF8')
        ? 'GIF'
        : t.startsWith('RIFF') && t.slice(8, 12) === 'WEBP'
          ? 'WebP'
          : /<svg[\s>]/i.test(t)
            ? 'SVG'
            : /^\s*<(!doctype|html)/i.test(t)
              ? 'eine Webseite'
              : '';
    return kind ? `weder JPEG noch PNG, sondern ${kind}` : 'weder JPEG noch PNG';
}

/**
 * Bild dekodieren, drehen und auf w x h bringen
 *
 * @param {Buffer} src JPEG oder PNG
 * @param {number} w Zielbreite
 * @param {number} h Zielhöhe
 * @param {string} fit cover = füllen (Ränder abschneiden), contain = ganz zeigen
 * @param {boolean} [trim] contain ohne Ränder: das Ergebnis ist nur so groß wie das Bild selbst
 * @returns {{out: Buffer, w: number, h: number, alpha: boolean}} RGBA, Farben schon mit der Deckkraft verrechnet
 */
function scaleTo(src, w, h, fit, trim) {
    const jpeg = require('jpeg-js');
    let img,
        turn = 1;
    if (src[0] === 0xff && src[1] === 0xd8) {
        turn = exifOrientation(src);
        img = jpeg.decode(src, { useTArray: true, maxResolutionInMP: 80, maxMemoryUsageInMB: 1500 });
    } else if (src.length > 8 && src.readUInt32BE(0) === 0x89504e47) {
        if (src.length > 24 && src.readUInt32BE(16) * src.readUInt32BE(20) > MAX_PIXELS) {
            throw new Error('Bild zu groß (über 80 Megapixel)');
        }
        img = require('pngjs').PNG.sync.read(src);
    } else {
        throw new Error(unknownKind(src));
    }
    const W = img.width,
        H = img.height,
        px = img.data;
    const swap = turn >= 5;
    const iw = swap ? H : W, // Maße nach dem Drehen
        ih = swap ? W : H;
    // Pixel (x, y) des gedrehten Bildes -> Index im Original
    const at = (x, y) => {
        switch (turn) {
            case 2:
                return (y * W + (W - 1 - x)) * 4;
            case 3:
                return ((H - 1 - y) * W + (W - 1 - x)) * 4;
            case 4:
                return ((H - 1 - y) * W + x) * 4;
            case 5:
                return (x * W + y) * 4;
            case 6:
                return ((H - 1 - x) * W + y) * 4;
            case 7:
                return ((H - 1 - x) * W + (W - 1 - y)) * 4;
            case 8:
                return (x * W + (W - 1 - y)) * 4;
            default:
                return (y * W + x) * 4;
        }
    };
    const scale = fit === 'contain' ? Math.min(w / iw, h / ih) : Math.max(w / iw, h / ih);
    const dw = Math.min(w, Math.max(1, Math.round(iw * scale))),
        dh = Math.min(h, Math.max(1, Math.round(ih * scale)));
    if (trim) {
        w = dw;
        h = dh;
    }
    const ox = (w - dw) >> 1,
        oy = (h - dh) >> 1;
    const sx = (iw - dw / scale) / 2, // Ausschnitt im Quellbild
        sy = (ih - dh / scale) / 2;
    const out = Buffer.alloc(w * h * 4);
    let alpha = false;
    const clampX = v => Math.min(iw - 1, Math.max(0, v)),
        clampY = v => Math.min(ih - 1, Math.max(0, v));
    for (let y = 0; y < dh; y++) {
        const y0 = clampY(Math.floor(sy + y / scale)),
            y1 = Math.max(y0 + 1, Math.min(ih, Math.floor(sy + (y + 1) / scale)));
        for (let x = 0; x < dw; x++) {
            const x0 = clampX(Math.floor(sx + x / scale)),
                x1 = Math.max(x0 + 1, Math.min(iw, Math.floor(sx + (x + 1) / scale)));
            let r = 0,
                g = 0,
                b = 0,
                al = 0,
                n = 0;
            if (scale >= 1) {
                // vergrößern: zwischen vier Nachbarn mitteln
                const fx = sx + (x + 0.5) / scale - 0.5,
                    fy = sy + (y + 0.5) / scale - 0.5;
                const ix = Math.floor(fx),
                    iy = Math.floor(fy);
                for (const [qx, qy, f] of [
                    [ix, iy, (1 - fx + ix) * (1 - fy + iy)],
                    [ix + 1, iy, (fx - ix) * (1 - fy + iy)],
                    [ix, iy + 1, (1 - fx + ix) * (fy - iy)],
                    [ix + 1, iy + 1, (fx - ix) * (fy - iy)],
                ]) {
                    const i = at(clampX(qx), clampY(qy)),
                        a = (px[i + 3] / 255) * f;
                    r += px[i] * a;
                    g += px[i + 1] * a;
                    b += px[i + 2] * a;
                    al += a;
                }
                n = 1;
            } else {
                for (let yy = y0; yy < y1; yy++) {
                    for (let xx = x0; xx < x1; xx++) {
                        const i = at(xx, yy),
                            a = px[i + 3] / 255;
                        r += px[i] * a;
                        g += px[i + 1] * a;
                        b += px[i + 2] * a;
                        al += a;
                        n++;
                    }
                }
            }
            const i = ((y + oy) * w + x + ox) * 4;
            out[i] = r / n;
            out[i + 1] = g / n;
            out[i + 2] = b / n;
            out[i + 3] = Math.round((al / n) * 255);
            if (out[i + 3] < 250) {
                alpha = true;
            }
        }
    }
    return { out, w, h, alpha };
}

/**
 * RGBA -> RGB565, little endian
 *
 * @param {number} r Rot
 * @param {number} g Grün
 * @param {number} b Blau
 * @returns {number} Farbwert
 */
const rgb565 = (r, g, b) => ((r >> 3) << 11) | ((g >> 2) << 5) | (b >> 3);

/**
 * JPEG, notfalls mit geringerer Qualität, bis es in maxBytes passt
 *
 * @param {Buffer} out RGBA
 * @param {number} w Breite
 * @param {number} h Höhe
 * @param {{quality?: number, maxBytes?: number}} o Angaben
 * @returns {Buffer} JPEG
 */
function encodeJpeg(out, w, h, o) {
    let q = o.quality || 85;
    for (;;) {
        const jpg = require('jpeg-js').encode({ data: out, width: w, height: h }, q).data;
        if (!o.maxBytes || jpg.length <= o.maxBytes || q <= 10) {
            return jpg;
        }
        q = Math.max(10, q - 20);
    }
}

/**
 * Bild auf w x h bringen, Durchsichtiges vor Schwarz
 *
 * @param {Buffer} src JPEG oder PNG
 * @param {number} w Zielbreite
 * @param {number} h Zielhöhe
 * @param {string} fit cover = füllen (Ränder abschneiden), contain = ganz zeigen (schwarze Ränder)
 * @param {{quality?: number, maxBytes?: number, raw?: boolean, dark?: number}} [o] JPEG-Qualität (wird gesenkt, bis
 *   maxBytes passt) oder rohes RGB565 mit Abdunkeln in %
 * @returns {Buffer} JPEG (baseline) oder RGB565
 */
function convert(src, w, h, fit, o = {}) {
    const { out } = scaleTo(src, w, h, fit);
    if (o.raw) {
        const f = (100 - Math.max(0, Math.min(80, Number(o.dark) || 0))) / 100;
        const rgb = Buffer.alloc(w * h * 2);
        for (let i = 0, k = 0; k < rgb.length; i += 4, k += 2) {
            rgb.writeUInt16LE(rgb565(out[i] * f, out[i + 1] * f, out[i + 2] * f), k);
        }
        return rgb;
    }
    return encodeJpeg(out, w, h, o);
}

/**
 * Bild für eine Bild-Kachel, höchstens w x h groß
 *
 * @param {Buffer} src JPEG oder PNG
 * @param {number} w Breite der Kachel
 * @param {number} h Höhe der Kachel
 * @param {string} fit cover = füllen, contain = ganz zeigen
 * @param {{bg?: string, maxBytes?: number}} [o] bg (#rrggbb): immer ein JPEG vor dieser Farbe, für die Vorschau
 * @returns {{data: Buffer, w: number, h: number, cf: string}} cf: jpg, 565 (RGB565) oder 565a8 (RGB565, dahinter die
 *   Deckkraft je Bildpunkt)
 */
function tileImage(src, w, h, fit, o = {}) {
    const s = scaleTo(src, w, h, fit, true);
    const n = s.w * s.h;
    if (o.bg) {
        const c = parseInt(o.bg.slice(1), 16) || 0;
        for (let i = 0; i < s.out.length; i += 4) {
            const rest = 1 - s.out[i + 3] / 255;
            s.out[i] = Math.min(255, s.out[i] + ((c >> 16) & 255) * rest);
            s.out[i + 1] = Math.min(255, s.out[i + 1] + ((c >> 8) & 255) * rest);
            s.out[i + 2] = Math.min(255, s.out[i + 2] + (c & 255) * rest);
        }
        return { data: encodeJpeg(s.out, s.w, s.h, o), w: s.w, h: s.h, cf: 'jpg' };
    }
    if (!s.alpha && n > RAW_PIXELS) {
        return { data: encodeJpeg(s.out, s.w, s.h, { quality: 88 }), w: s.w, h: s.h, cf: 'jpg' };
    }
    const data = Buffer.alloc(n * (s.alpha ? 3 : 2));
    for (let i = 0, k = 0; k < n; i += 4, k++) {
        const a = s.out[i + 3],
            f = s.alpha && a ? 255 / a : 1; // die Farbe ohne Deckkraft, das Verrechnen macht das Panel
        data.writeUInt16LE(
            rgb565(Math.min(255, s.out[i] * f), Math.min(255, s.out[i + 1] * f), Math.min(255, s.out[i + 2] * f)),
            k * 2,
        );
        if (s.alpha) {
            data[n * 2 + k] = a;
        }
    }
    return { data, w: s.w, h: s.h, cf: s.alpha ? '565a8' : '565' };
}

/**
 * Im Worker umrechnen, damit der Adapter währenddessen weiterläuft
 *
 * @param {Buffer} src Original
 * @param {number} w Breite
 * @param {number} h Höhe
 * @param {object} o Angaben für convert() bzw. mit tile: true für tileImage()
 * @returns {Promise<any>} Ergebnis
 */
function inWorker(src, w, h, o) {
    return new Promise((resolve, reject) => {
        const wk = new Worker(__filename, { workerData: { data: src, w, h, ...o } });
        const timer = setTimeout(() => {
            wk.terminate().catch(() => undefined);
            reject(new Error('Umrechnen dauert zu lange'));
        }, 60000);
        wk.once('message', m => {
            clearTimeout(timer);
            if (!m.ok) {
                reject(new Error(m.error));
            } else if (m.data.cf) {
                resolve({ ...m.data, data: Buffer.from(m.data.data) });
            } else {
                resolve(Buffer.from(m.data));
            }
        });
        wk.once('error', e => {
            clearTimeout(timer);
            reject(e);
        });
    });
}

if (!isMainThread && parentPort && workerData && workerData.data) {
    const d = workerData;
    try {
        const data = (d.tile ? tileImage : convert)(Buffer.from(d.data), d.w, d.h, d.fit, d);
        parentPort.postMessage({ ok: true, data });
    } catch (e) {
        parentPort.postMessage({ ok: false, error: e.message });
    }
}

module.exports = { convert, tileImage, inWorker, exifOrientation };
