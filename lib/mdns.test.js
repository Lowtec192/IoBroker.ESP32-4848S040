'use strict';

const { expect } = require('chai');
const { EventEmitter } = require('node:events');
const { discover, makeResolver, parseTxt, queryA } = require('./mdns');

/** Ersatz fuer multicast-dns: antwortet auf Anfragen mit vorbereiteten Paketen */
function fakeMdns(responses) {
    return () => {
        const e = new EventEmitter();
        e.query = q => {
            e.queries = (e.queries || 0) + 1;
            setTimeout(() => {
                for (const r of responses(q)) {
                    e.emit('response', r);
                }
            }, 10);
        };
        e.destroy = () => undefined;
        return e;
    };
}

describe('mdns', () => {
    it('parseTxt', () => {
        expect(parseTxt([Buffer.from('device=wandpanel'), Buffer.from('Version=3.16')])).to.deep.equal({
            device: 'wandpanel',
            version: '3.16',
        });
        expect(parseTxt(undefined)).to.deep.equal({});
    });

    it('discover findet Wandpanels und Statusdisplays, sonst nichts', async () => {
        const f = fakeMdns(() => [
            {
                answers: [
                    { name: '_http._tcp.local', type: 'PTR', data: 'wandpanel-a1b2c3._http._tcp.local' },
                    { name: '_http._tcp.local', type: 'PTR', data: 'drucker._http._tcp.local' },
                    { name: '_http._tcp.local', type: 'PTR', data: 'rack._http._tcp.local' },
                ],
                additionals: [
                    { name: 'wandpanel-a1b2c3._http._tcp.local', type: 'SRV', data: { target: 'wandpanel-a1b2c3.local', port: 80 } },
                    {
                        name: 'wandpanel-a1b2c3._http._tcp.local',
                        type: 'TXT',
                        data: [Buffer.from('device=wandpanel'), Buffer.from('version=0.6.1'), Buffer.from('name=Flur')],
                    },
                    { name: 'wandpanel-a1b2c3.local', type: 'A', data: '192.168.1.50' },
                    { name: 'drucker._http._tcp.local', type: 'SRV', data: { target: 'drucker.local', port: 80 } },
                    { name: 'drucker.local', type: 'A', data: '192.168.1.9' },
                    { name: 'rack._http._tcp.local', type: 'SRV', data: { target: 'rack.local', port: 80 } },
                    {
                        name: 'rack._http._tcp.local',
                        type: 'TXT',
                        data: [Buffer.from('device=statusdisplay'), Buffer.from('version=3.35'), Buffer.from('ws=81')],
                    },
                    { name: 'rack.local', type: 'A', data: '192.168.1.60' },
                ],
            },
        ]);
        const found = await discover(150, f);
        expect(found).to.deep.equal([
            { name: 'rack', host: 'rack', ip: '192.168.1.60', version: '3.35', device: 'statusdisplay' },
            { name: 'Flur', host: 'wandpanel-a1b2c3', ip: '192.168.1.50', version: '0.6.1', device: 'wandpanel' },
        ]);
    });

    it('queryA', async () => {
        const f = fakeMdns(q =>
            q.questions[0].name === 'wandpanel.local' ? [{ answers: [{ name: 'wandpanel.local', type: 'A', data: '10.0.0.7' }] }] : [],
        );
        expect(await queryA('Wandpanel.local', 200, f)).to.equal('10.0.0.7');
        expect(await queryA('anders.local', 100, f)).to.equal('');
    });

    it('Resolver: IP durch, .local per mDNS mit Merken', async () => {
        let mdnsCalls = 0;
        const r = makeResolver({
            lookup: async () => '',
            mdns: async h => {
                mdnsCalls++;
                return h === 'wandpanel.local' ? '10.0.0.7' : '';
            },
        });
        expect(await r('192.168.1.5')).to.equal('192.168.1.5');
        expect(await r('192.168.1.5:8080')).to.equal('192.168.1.5:8080');
        expect(await r('display.fritz.box')).to.equal('display.fritz.box');
        expect(await r('wandpanel.local')).to.equal('10.0.0.7');
        expect(await r('wandpanel.local:81')).to.equal('10.0.0.7:81');
        expect(mdnsCalls).to.equal(1);
        const e = await r('weg.local').catch(x => x);
        expect(e.code).to.equal('MDNS');
    });
});
