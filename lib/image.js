'use strict';

/**
 * Bilder für die Diashow verkleinern (JPEG und PNG, reines JavaScript). Läuft als Worker, weil das Dekodieren
 * großer Fotos den Adapter sonst für Sekunden blockieren würde:
 *   new Worker('image.js', {workerData: {data, w, h, fit, ...}}) -> Nachricht {ok, data} oder {ok: false, error}
 * Ergebnis ist ein JPEG, mit {raw: true, dark: 0..80} stattdessen ein Hintergrundbild fürs Panel (RGB565, little endian).
 */

const { parentPort, workerData, isMainThread } = require('node:worker_threads');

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
 * Bild auf w x h bringen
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
    const jpeg = require('jpeg-js');
    let img,
        turn = 1;
    if (src[0] === 0xff && src[1] === 0xd8) {
        turn = exifOrientation(src);
        img = jpeg.decode(src, { useTArray: true, maxResolutionInMP: 80, maxMemoryUsageInMB: 1500 });
    } else if (src.length > 8 && src.readUInt32BE(0) === 0x89504e47) {
        img = require('pngjs').PNG.sync.read(src);
    } else {
        throw new Error('weder JPEG noch PNG');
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
    const ox = (w - dw) >> 1,
        oy = (h - dh) >> 1;
    const sx = (iw - dw / scale) / 2, // Ausschnitt im Quellbild
        sy = (ih - dh / scale) / 2;
    const out = Buffer.alloc(w * h * 4);
    for (let i = 3; i < out.length; i += 4) {
        out[i] = 255;
    }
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
                }
                n = 1;
            } else {
                for (let yy = y0; yy < y1; yy++) {
                    for (let xx = x0; xx < x1; xx++) {
                        const i = at(xx, yy),
                            a = px[i + 3] / 255; // durchsichtige PNGs vor Schwarz
                        r += px[i] * a;
                        g += px[i + 1] * a;
                        b += px[i + 2] * a;
                        n++;
                    }
                }
            }
            const i = ((y + oy) * w + x + ox) * 4;
            out[i] = r / n;
            out[i + 1] = g / n;
            out[i + 2] = b / n;
        }
    }
    if (o.raw) {
        const f = (100 - Math.max(0, Math.min(80, Number(o.dark) || 0))) / 100;
        const rgb = Buffer.alloc(w * h * 2);
        for (let i = 0, k = 0; k < rgb.length; i += 4, k += 2) {
            const r = out[i] * f,
                g = out[i + 1] * f,
                b = out[i + 2] * f;
            rgb.writeUInt16LE(((r >> 3) << 11) | ((g >> 2) << 5) | (b >> 3), k);
        }
        return rgb;
    }
    let q = o.quality || 85;
    for (;;) {
        const jpg = jpeg.encode({ data: out, width: w, height: h }, q).data;
        if (!o.maxBytes || jpg.length <= o.maxBytes || q <= 10) {
            return jpg;
        }
        q = Math.max(10, q - 20);
    }
}

if (!isMainThread && parentPort && workerData && workerData.data) {
    const d = workerData;
    try {
        const data = convert(Buffer.from(d.data), d.w, d.h, d.fit, d);
        parentPort.postMessage({ ok: true, data });
    } catch (e) {
        parentPort.postMessage({ ok: false, error: e.message });
    }
}

module.exports = { convert, exifOrientation };
