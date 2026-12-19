'use strict';

/**
 * Werte zwischen ioBroker und Panel umwandeln. Das Panel kennt nur Text;
 * der Typ kommt aus common.type des Zielobjekts.
 */

const { createHash } = require('node:crypto');

const TRUE_WORDS = ['true', '1', 'on', 'an', 'ja', 'yes', 'ein'];
const FALSE_WORDS = ['false', '0', 'off', 'aus', 'nein', 'no', ''];

/**
 * ioBroker-Wert -> Text fürs Panel
 *
 * @param {any} val Wert
 * @returns {string} Text
 */
function toPanel(val) {
    if (val === null || val === undefined) {
        return '';
    }
    if (typeof val === 'boolean') {
        return val ? 'true' : 'false';
    }
    if (typeof val === 'number') {
        return Number.isFinite(val) ? String(val) : '';
    }
    if (typeof val === 'object') {
        try {
            return JSON.stringify(val);
        } catch {
            return '';
        }
    }
    return String(val);
}

/** Längere Texte gehen nur gekürzt ans Gerät: anzeigen kann es sie nicht, und ab 15 kB risse die Verbindung ab */
const TEXT_MAX = 2000;

/**
 * Langen Text kürzen, z. B. ein Bild als data:-URL. Die Prüfsumme am Ende sorgt dafür, dass eine Änderung auffällt.
 *
 * @param {string} s Text
 * @returns {string} Text, höchstens etwa 200 Zeichen, wenn er zu lang war
 */
function shorten(s) {
    if (s.length <= TEXT_MAX) {
        return s;
    }
    return `${s.slice(0, 160)}…#${createHash('sha1').update(s).digest('hex').slice(0, 12)}`;
}

/**
 * Text vom Panel -> ioBroker-Wert passend zum Objekt
 *
 * @param {string} text Text vom Panel
 * @param {Partial<ioBroker.StateCommon>|undefined} common common des Zielobjekts
 * @returns {{ok: true, val: any} | {ok: false, error: string}} Ergebnis
 */
function fromPanel(text, common) {
    const s = text === null || text === undefined ? '' : String(text);
    const type = (common && common.type) || 'mixed';
    if (type === 'boolean') {
        const l = s.trim().toLowerCase();
        if (TRUE_WORDS.includes(l)) {
            return { ok: true, val: true };
        }
        if (FALSE_WORDS.includes(l)) {
            return { ok: true, val: false };
        }
        const n = Number(l.replace(',', '.'));
        if (Number.isFinite(n)) {
            return { ok: true, val: n !== 0 };
        }
        return { ok: false, error: `"${s}" ist kein Wahrheitswert` };
    }
    if (type === 'number') {
        const l = s.trim().toLowerCase();
        if (l === 'true' || l === 'false') {
            return { ok: true, val: l === 'true' ? 1 : 0 };
        }
        const n = Number(l.replace(',', '.'));
        if (l === '' || !Number.isFinite(n)) {
            return { ok: false, error: `"${s}" ist keine Zahl` };
        }
        let v = n;
        if (common && typeof common.min === 'number' && v < common.min) {
            v = common.min;
        }
        if (common && typeof common.max === 'number' && v > common.max) {
            v = common.max;
        }
        return { ok: true, val: v };
    }
    if (type === 'mixed') {
        // ohne Typangabe: offensichtliche Zahlen und Wahrheitswerte umwandeln
        const l = s.trim();
        if (l === 'true' || l === 'false') {
            return { ok: true, val: l === 'true' };
        }
        if (l !== '' && /^-?\d+(\.\d+)?$/.test(l)) {
            return { ok: true, val: Number(l) };
        }
    }
    return { ok: true, val: s };
}

/**
 * Seriennummer/Name für Objekt-IDs bereinigen
 *
 * @param {string} s Text
 * @returns {string} erlaubte ID
 */
function safeId(s) {
    return String(s || '')
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '_')
        .replace(/^_+|_+$/g, '');
}

module.exports = { toPanel, shorten, fromPanel, safeId };
