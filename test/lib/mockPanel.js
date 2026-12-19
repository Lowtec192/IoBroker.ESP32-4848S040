'use strict';

/**
 * Nachbildung eines Wandpanels (Firmware 0.6.1) für Tests:
 * REST auf einem freien Port, WebSocket auf einem zweiten.
 * Mit opts.store wie Firmware 0.19.0: Sicherung, Verläufe, Diashow, Firmware und Ereignisse über den Adapter.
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
        store: !!opts.store,
        version: opts.version || (opts.store ? '0.19.0' : '0.6.1'),
        board: opts.board,
        colsMax: opts.colsMax || 6,
        fresh: !!opts.fresh,
        layout: opts.layout || { pages: [] },
        settings: { name: opts.name || 'Wandpanel Flur', hostname: '', brightness: 80, ssid: 'MeinNetz', pclkMHz: 15 },
        secrets: { webPass: 'web-geheim', apiKey: opts.apiKey || '', wifiPass: 'wlan-geheim', menuPin: '1234' },
        files: opts.files || {}, // Pfad -> {data: Buffer, t: s}
        slides: [],
        tileImgs: [],
        bgs: [],
        w: opts.w,
        h: opts.h,
        updates: [],
        restarts: 0,
        msgs: [],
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
        const chunks = [];
        req.on('data', d => chunks.push(d));
        req.on('end', async () => {
            const send = (o, code = 200) => {
                res.writeHead(code, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(o));
            };
            const raw = Buffer.concat(chunks);
            const type = String(req.headers['content-type'] || '');
            const url = new URL(req.url, 'http://x');
            const q = k => url.searchParams.get(k) || '';
            if (m.store && type.startsWith('multipart/')) {
                const form = await new Response(raw, { headers: { 'content-type': type } }).formData();
                const f = form.get('file');
                const data = Buffer.from(await f.arrayBuffer());
                if (url.pathname === '/api/update') {
                    m.updates.push({ name: f.name, data, size: Number(req.headers['x-file-size']) });
                } else if (url.pathname.startsWith('/api/bg')) {
                    m.bgs.push({ url: url.pathname, data });
                } else {
                    m.files[`${q('path') === '/' ? '' : q('path')}/${f.name}`] = { data, t: Math.floor(Date.now() / 1000) };
                }
                return send({ ok: true });
            }
            if (m.store && url.pathname === '/api/tileimg') {
                const [magic, n, w, h, cf, tag] = raw.subarray(0, 64).toString('latin1').trim().split(' ');
                m.tileImgs.push({ magic, n, w, h, cf, tag, data: raw.subarray(64) });
                return send({ ok: true });
            }
            if (m.store && url.pathname === '/api/slide') {
                m.slides.push(raw);
                return send({ ok: true });
            }
            const j = raw.length ? JSON.parse(raw.toString()) : {};
            m.rest.push({ method: req.method, url: req.url, body: j });
            if (url.pathname === '/api/layout') {
                return send(m.layout);
            }
            if (m.store) {
                switch (url.pathname) {
                    case '/api/backup/manifest': {
                        const auth = !!m.apiKey;
                        return send({
                            ok: true,
                            board: m.board || '4848s040',
                            serial: m.serial,
                            name: m.settings.name,
                            version: m.version,
                            colsMax: m.colsMax,
                            secrets: auth,
                            settings: auth ? { ...m.settings, ...m.secrets } : m.settings,
                            files: Object.entries(m.files).map(([path, f]) => ({ path, size: f.data.length, t: f.t })),
                        });
                    }
                    case '/api/files/get': {
                        const f = m.files[q('path')];
                        if (!f) {
                            return send({ ok: false, error: 'nicht gefunden' }, 404);
                        }
                        res.writeHead(200);
                        return res.end(f.data);
                    }
                    case '/api/files/op':
                        delete m.files[j.path];
                        return send({ ok: true });
                    case '/api/settings':
                        m.posted = j;
                        return send({ ok: true });
                    case '/api/restart':
                        m.restarts++;
                        return send({ ok: true });
                    case '/api/picsum.jpg':
                        res.writeHead(200);
                        return res.end(opts.picsum);
                }
            }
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
            if (j.t === 'store') {
                m.offer = j;
            }
            if (j.t === 'hello') {
                if (m.apiKey && j.key !== m.apiKey) {
                    ws.send('{"t":"error","msg":"Schlüssel falsch"}');
                    ws.close();
                    return;
                }
                m.clients.add(ws);
                ws.send(JSON.stringify({ t: 'info', device: 'wandpanel', version: m.version, board: m.board, w: m.w, h: m.h, store: m.store ? 1 : undefined, fresh: m.fresh, name: m.name, serial: m.serial, rev: 1, page: m.page, pages: 3, ids: m.ids, titles: m.titles }));
                ws.send(JSON.stringify(status()));
            } else if (j.t === 'objr' || j.t === 'iobr' || j.t === 'hist') {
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
    /** Anfrage mit Antwort (hist, iobr) */
    m.ask = o =>
        new Promise((resolve, reject) => {
            const req = ++m.reqNo;
            m.waiting[req] = resolve;
            broadcast({ ...o, req, to: 2 });
            setTimeout(() => reject(new Error(`keine Antwort auf ${o.t}`)), 10000);
        });
    m.emit = broadcast;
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
