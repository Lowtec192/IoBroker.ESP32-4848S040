'use strict';

const { expect } = require('chai');
const { Panel } = require('./panel');
const { createMockPanel } = require('../test/lib/mockPanel');

const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(cond, ms = 4000) {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
        if (cond()) {
            return;
        }
        await wait(20);
    }
    throw new Error('Zeitlimit');
}

describe('Panel', function () {
    this.timeout(15000);
    let mock, p;
    beforeEach(async () => {
        mock = await createMockPanel({ apiKey: 'geheim' }).listen();
    });
    afterEach(async () => {
        if (p) {
            p.stop();
        }
        await mock.close();
    });

    it('meldet sich an, empfängt info und Zustand, schickt Werte', async () => {
        p = new Panel({ host: `127.0.0.1:${mock.httpPort}`, apiKey: 'geheim', wsPort: mock.wsPort });
        let info, status;
        p.on('info', m => (info = m));
        p.on('status', s => (status = s));
        p.start();
        await until(() => info && status);
        expect(p.connected).to.equal(true);
        expect(info.serial).to.equal('a1b2c3');
        expect(info.titles).to.deep.equal(['Zuhause', 'Heizung', 'Saugroboter']);
        expect(status.relays).to.have.length(3);
        p.sendVals({ '0_userdata.0.licht': 'true' });
        p.sendVal('0_userdata.0.temp', '21.5');
        await until(() => mock.values['0_userdata.0.temp'] === '21.5');
        expect(mock.values['0_userdata.0.licht']).to.equal('true');
    });

    it('meldet Bedienungen und Seitenwechsel', async () => {
        p = new Panel({ host: `127.0.0.1:${mock.httpPort}`, apiKey: 'geheim', wsPort: mock.wsPort });
        const sets = [];
        let page = -1;
        p.on('set', (id, val) => sets.push([id, val]));
        p.on('page', n => (page = n));
        p.start();
        await until(() => p.connected);
        mock.press('0_userdata.0.licht', 'false');
        p.send({ t: 'page', page: 2 });
        await until(() => sets.length && page === 2);
        expect(sets[0]).to.deep.equal(['0_userdata.0.licht', 'false']);
    });

    it('REST mit API-Schlüssel, Fehlermeldung ohne', async () => {
        p = new Panel({ host: `127.0.0.1:${mock.httpPort}`, apiKey: 'geheim', wsPort: mock.wsPort });
        const s = await p.rest('/api/status');
        expect(s.serial).to.equal('a1b2c3');
        const bad = new Panel({ host: `127.0.0.1:${mock.httpPort}`, apiKey: 'falsch' });
        const e = await bad.rest('/api/status').catch(x => x);
        expect(e.message).to.match(/API-Schlüssel/);
    });

    it('falscher Schlüssel: Fehler, keine Verbindung', async () => {
        p = new Panel({ host: `127.0.0.1:${mock.httpPort}`, apiKey: 'falsch', wsPort: mock.wsPort });
        let err;
        p.on('error', e => (err = e));
        p.start();
        await until(() => err);
        expect(err.message).to.match(/Schlüssel/);
        expect(p.connected).to.equal(false);
    });

    it('verbindet nach Abbruch neu', async () => {
        p = new Panel({ host: `127.0.0.1:${mock.httpPort}`, apiKey: 'geheim', wsPort: mock.wsPort });
        p.retry = 200;
        let infos = 0;
        p.on('info', () => infos++);
        p.start();
        await until(() => infos === 1);
        p.retry = 200;
        mock.dropClients();
        await until(() => !p.connected);
        await until(() => infos === 2, 6000);
        expect(p.connected).to.equal(true);
    });
});
