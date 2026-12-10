'use strict';

const { expect } = require('chai');
const { toPanel, fromPanel, safeId } = require('./convert');

describe('convert', () => {
    it('toPanel', () => {
        expect(toPanel(true)).to.equal('true');
        expect(toPanel(false)).to.equal('false');
        expect(toPanel(21.5)).to.equal('21.5');
        expect(toPanel(null)).to.equal('');
        expect(toPanel(undefined)).to.equal('');
        expect(toPanel(NaN)).to.equal('');
        expect(toPanel('Text')).to.equal('Text');
        expect(toPanel({ a: 1 })).to.equal('{"a":1}');
    });

    it('fromPanel boolean', () => {
        const c = { type: 'boolean' };
        expect(fromPanel('true', c)).to.deep.equal({ ok: true, val: true });
        expect(fromPanel('false', c)).to.deep.equal({ ok: true, val: false });
        expect(fromPanel('1', c)).to.deep.equal({ ok: true, val: true });
        expect(fromPanel('An', c)).to.deep.equal({ ok: true, val: true });
        expect(fromPanel('0,0', c)).to.deep.equal({ ok: true, val: false });
        expect(fromPanel('vielleicht', c).ok).to.equal(false);
    });

    it('fromPanel number mit Komma und Grenzen', () => {
        const c = { type: 'number', min: 4, max: 30 };
        expect(fromPanel('21,5', c)).to.deep.equal({ ok: true, val: 21.5 });
        expect(fromPanel('2', c)).to.deep.equal({ ok: true, val: 4 });
        expect(fromPanel('99', c)).to.deep.equal({ ok: true, val: 30 });
        expect(fromPanel('true', { type: 'number' })).to.deep.equal({ ok: true, val: 1 });
        expect(fromPanel('', c).ok).to.equal(false);
        expect(fromPanel('abc', c).ok).to.equal(false);
    });

    it('fromPanel string und mixed', () => {
        expect(fromPanel('42', { type: 'string' })).to.deep.equal({ ok: true, val: '42' });
        expect(fromPanel('42', { type: 'mixed' })).to.deep.equal({ ok: true, val: 42 });
        expect(fromPanel('true', undefined)).to.deep.equal({ ok: true, val: true });
        expect(fromPanel('#ff8800', undefined)).to.deep.equal({ ok: true, val: '#ff8800' });
    });

    it('safeId', () => {
        expect(safeId('A1B2C3')).to.equal('a1b2c3');
        expect(safeId('192.168.1.5')).to.equal('192_168_1_5');
    });
});
