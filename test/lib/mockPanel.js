'use strict';

/**
 * Nachbildung eines Wandpanels (Firmware 0.6.1) für Tests:
 * REST auf einem freien Port, WebSocket auf einem zweiten.
 */
const http = require('node:http');
const { WebSocketServer } = require('ws');

function createMockPanel(opts = {}) {
    const m = {
        apiKey: opts.apiKey || '',
        serial: opts.serial || 'a1b2c3',
        name: opts.name || 'Wandpanel Flur',
        ids: opts.ids || ['0_userdata.0.licht', '0_userdata.0.temp'],
        titles: ['Zuhause', 'Heizung', 'Saugroboter'],
        page: 0,
        sleep: 0,
        brightness: 80,
        relays: [false, false, false],
        values: {},
        received: [],
        waiting: {},
        reqNo: 0,
        rest: [],
        clients: new Set(),
        httpPort: 0,
        wsPort: 0,
    };
    const status = () => ({ t: 'st', page: m.page, sleep: m.sleep, brightness: m.brightness, backlight: m.brightness, sd: true, update: '', relays: m.relays });
    const broadcast = o => {
        for (const c of m.clients) {
            c.send(JSON.stringify(o));
        }
    };
    const srv = http.createServer((req, res) => {
        if (m.apiKey && req.headers['x-api-key'] !== m.apiKey) {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end('{"ok":false,"error":"Anmeldung"}');
            return;
        }
        let body = '';
        req.on('data', d => (body += d));
        req.on('end', () => {
            const send = o => {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(o));
            };
            const j = body ? JSON.parse(body) : {};
            m.rest.push({ method: req.method, url: req.url, body: j });
            if (req.url === '/api/status') {
                return send({
                    device: 'wandpanel',
                    name: m.name,
                    version: '0.6.1',
                    serial: m.serial,
                    ip: '127.0.0.1',
                    rssi: -55,
                    uptime: 100,
                    temp: 45.24,
                    heapFree: 150000,
                    psramFree: 6000000,
                    sleep: m.sleep,
                    brightness: m.brightness,
                    sd: { mounted: true, total: 16e9, used: 1e9 },
                    ota: { state: 'idle', current: '0.6.1', latest: '0.6.2', available: true },
                    relays: m.relays,
                });
            }
            if (req.url === '/api/display') {
                if (typeof j.brightness === 'number') {
                    m.brightness = j.brightness;
                    broadcast(status());
                }
                return send({ ok: true });
            }
            if (req.url === '/api/relay') {
                m.relays[j.relay - 1] = !!j.on;
                broadcast(status());
                return send({ ok: true });
            }
            send({ ok: true });
        });
    });
    const wss = new WebSocketServer({ noServer: true });
    const wsSrv = http.createServer();
    wsSrv.on('upgrade', (req, sock, head) => wss.handleUpgrade(req, sock, head, ws => wss.emit('connection', ws)));
    wss.on('connection', ws => {
        ws.on('message', data => {
            const j = JSON.parse(String(data));
            m.received.push(j);
            if (j.t === 'hello') {
                if (m.apiKey && j.key !== m.apiKey) {
                    ws.send('{"t":"error","msg":"Schlüssel falsch"}');
                    ws.close();
                    return;
                }
                m.clients.add(ws);
                ws.send(JSON.stringify({ t: 'info', device: 'wandpanel', version: '0.6.1', name: m.name, serial: m.serial, rev: 1, page: m.page, pages: 3, ids: m.ids, titles: m.titles }));
                ws.send(JSON.stringify(status()));
            } else if (j.t === 'objr') {
                const w = m.waiting[j.req];
                if (w) {
                    delete m.waiting[j.req];
                    w({ ...j, raw: String(data) });
                }
            } else if (j.t === 'vals') {
                Object.assign(m.values, j.v);
            } else if (j.t === 'val') {
                m.values[j.id] = j.val;
            } else if (j.t === 'page') {
                m.page = j.page;
                broadcast({ t: 'page', page: m.page });
            } else if (j.t === 'screen') {
                m.sleep = j.on === false ? 2 : 0;
                broadcast(status());
            } else if (j.t === 'wake') {
                m.sleep = 0;
                broadcast(status());
            }
        });
        ws.on('close', () => m.clients.delete(ws));
    });
    m.listen = () =>
        new Promise(resolve => {
            srv.listen(0, '127.0.0.1', () => {
                m.httpPort = srv.address().port;
                wsSrv.listen(0, '127.0.0.1', () => {
                    m.wsPort = wsSrv.address().port;
                    resolve(m);
                });
            });
        });
    /** Bedienung am Panel */
    m.press = (id, val) => broadcast({ t: 'set', id, val });
    /** Datenpunkt-Suche wie aus dem Designer (Panel reicht sie mit "to" an den Adapter) */
    m.objq = (q, extra = {}) =>
        new Promise((resolve, reject) => {
            const req = ++m.reqNo;
            m.waiting[req] = resolve;
            broadcast({ t: 'objq', req, q, to: 3, ...extra });
            setTimeout(() => reject(new Error('keine Antwort auf objq')), 5000);
        });
    m.palm = () => broadcast({ t: 'palm' });
    m.changeLayout = ids => {
        m.ids = ids;
        broadcast({ t: 'ids', rev: 2, ids, titles: m.titles });
    };
    m.dropClients = () => {
        for (const c of m.clients) {
            c.terminate();
        }
    };
    m.close = () =>
        new Promise(resolve => {
            m.dropClients();
            wss.close();
            srv.close(() => wsSrv.close(() => resolve()));
        });
    return m;
}

module.exports = { createMockPanel };
