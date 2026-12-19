/*
 * Alarmanlage für ioBroker (JavaScript-Adapter)
 * Alarmanlage · entwickelt von Lowtec zusammen mit Claude (Anthropic)
 *
 * Passt zur Kachel „Alarmanlage“ des Wandpanels (Firmware ab 0.24.1). Die Datenpunkte legt das Skript selbst an.
 * Anleitung: docs/alarmanlage.md im Repo Lowtec192/ioBroker.esp32-4848s040
 *
 *   0_userdata.0.alarmanlage.befehl       Panel -> Skript:  0 unscharf, 1 extern, 2 intern, 3 Nacht
 *   0_userdata.0.alarmanlage.zustand      Skript -> Panel:  wie oben, dazu 9 = wird gerade scharf
 *   0_userdata.0.alarmanlage.ausgeloest   Alarm
 *   0_userdata.0.alarmanlage.restzeit     Sekunden (Ausgangs- und Eingangsverzögerung)
 *   0_userdata.0.alarmanlage.offen        Namen der offenen Fenster und Türen
 *   0_userdata.0.alarmanlage.stoerung     Melder fehlt, nicht erreichbar oder Batterie schwach
 *   0_userdata.0.alarmanlage.protokoll    die letzten Ereignisse als JSON
 *
 * Grundregeln:
 *   - Solange die Anlage scharf ist, nimmt sie nur „unscharf“ an. Sonst könnte jemand während der Eingangsverzögerung
 *     ohne PIN auf „intern“ umschalten und so den Alarm verhindern.
 *   - Was beim Scharfwerden schon offen ist, wird übersprungen und gemeldet. Wird es geschlossen, ist es wieder dabei.
 *   - Nach einem Neustart macht die Anlage dort weiter, wo sie war. Was in der Zwischenzeit geöffnet wurde, löst aus.
 *
 * Das ist eine Smart-Home-Lösung und keine zertifizierte Einbruchmeldeanlage.
 */

const CONFIG = {
    basis: '0_userdata.0.alarmanlage',

    // Alle Logik-Datenpunkte (true = offen) in diesem Ordner werden als Fenster- bzw. Türkontakte übernommen.
    kontaktOrdner: '0_userdata.0.Fensterkontakte',
    ausnehmen: [],                        // IDs aus dem Ordner, die nicht überwacht werden sollen

    // Kontakte, deren Name hierzu passt, lösen erst nach der Eingangsverzögerung aus (die Tür, durch die du heimkommst)
    eingang: /haust|wohnungst|eingang/i,

    // Weitere Melder. gruppe: 'huelle' (Fenster und Türen), 'innen' (Bewegungsmelder, nur bei extern),
    // 'immer' (Rauch, Wasser: auch unscharf). alarm = Wert, der auslöst (Vorgabe true).
    melder: [
        // { name: 'Wohnungstür',   id: 'zigbee.0.xxxx.opened',    gruppe: 'huelle', verzoegert: true },
        // { name: 'Bewegung Flur', id: 'zigbee.0.xxxx.occupancy', gruppe: 'innen',  verzoegert: true },
        // { name: 'Rauch Küche',   id: 'zigbee.0.xxxx.smoke',     gruppe: 'immer' },
    ],

    // ausgang/eingang: Verzögerung in Sekunden
    modi: {
        1: { name: 'Extern scharf', gruppen: ['huelle', 'innen'], ausgang: 45, eingang: 30 },
        2: { name: 'Intern scharf', gruppen: ['huelle'], ausgang: 0, eingang: 30 },
        3: { name: 'Nachtruhe', gruppen: ['huelle'], ausgang: 0, eingang: 30 },
    },

    // Wird bei Alarm geschaltet. „aus“ weglassen = bleibt danach, wie es ist.
    sirene: [
        // { id: 'zigbee.0.xxxx.state', an: true, aus: false },
    ],
    sireneSekunden: 180,                  // länger als 3 Minuten sollte eine Sirene draußen nicht am Stück laufen
    sireneMaxProAlarm: 3,                 // so oft darf ein neuer Melder sie beim selben Alarm wieder einschalten
    licht: [
        // { id: 'zigbee.0.xxxx.state', an: true },
        // { id: 'alexa2.0.Echo-Devices.xxxx.Commands.speak', an: 'Alarm! Alarm!' },
    ],

    // Nachrichten, leer = aus
    discordKanal: '',                     // z. B. 'discord.0.servers.123.channels.456', ohne „.send“ am Ende
    telegram: '',                         // z. B. 'telegram.0'
    meldeSchalten: true,                  // auch scharf/unscharf melden, nicht nur Alarm und Warnungen

    // Überwachung der Melder (optional)
    erreichbar: [
        // { name: 'Fenster Küche', id: 'zigbee.0.xxxx.available' },      // false = Störung
    ],
    batterien: [
        // { name: 'Fenster Küche', id: 'zigbee.0.xxxx.battery', unter: 15 },   // Prozent
    ],

    probebetrieb: false,                  // true: Sirene und Licht bleiben aus, Nachrichten beginnen mit „PROBE“
};

// ------------------------------------------------------------------------------------------------------------------

const UNSCHARF = 0;
const WIRD_SCHARF = 9;
const DP = (name) => `${CONFIG.basis}.${name}`;

const z = {
    zustand: UNSCHARF,       // was auch im Datenpunkt steht
    ziel: 0,                 // Modus, der nach der Ausgangsverzögerung gilt
    frist: 0,                // Ende der laufenden Verzögerung (ms), 0 = keine
    ausloeser: '',           // Melder, der die Eingangsverzögerung gestartet hat
    ausgeloest: false,
    uebersprungen: new Set(),
    sireneBis: 0,
    sireneZahl: 0,
    stoerung: '',
    protokoll: [],
};
let melder = [];
let takt = null;

// ---------- Hilfen ----------
const setze = (name, wert) => {
    const st = getState(DP(name));
    if (!st || st.val !== wert || !st.ack) setState(DP(name), wert, true);
};
const modus = () => CONFIG.modi[z.zustand];
const istScharf = () => !!modus();
const liste = (namen) => namen.join(', ');

function protokoll(text, stufe = 'info') {
    log(`Alarmanlage: ${text}`, stufe);
    z.protokoll.unshift({ zeit: formatDate(new Date(), 'TT.MM.JJJJ SS:mm:ss'), text });
    z.protokoll.length = Math.min(z.protokoll.length, 100);
    setze('protokoll', JSON.stringify(z.protokoll));
}

function melde(text) {
    const t = (CONFIG.probebetrieb ? 'PROBE – ' : '') + text;
    if (CONFIG.discordKanal) setState(`${CONFIG.discordKanal}.send`, t);
    if (CONFIG.telegram) sendTo(CONFIG.telegram, 'send', { text: t });
}

// true = löst aus, false = Ruhe, null = kein brauchbarer Wert
function ausgeloestBei(m, wert) {
    if (wert === null || wert === undefined || wert === '') return null;
    if (m.alarm !== undefined) return String(wert) === String(m.alarm);
    if (typeof wert === 'string') {
        const w = wert.toLowerCase();
        if (['true', '1', 'on', 'open', 'opened', 'offen'].includes(w)) return true;
        if (['false', '0', 'off', 'closed', 'close', 'zu', 'geschlossen'].includes(w)) return false;
        return null;
    }
    return !!wert;
}
const lies = (m) => (existsState(m.id) ? ausgeloestBei(m, getState(m.id).val) : null);

function schalte(eintraege, an) {
    if (CONFIG.probebetrieb) return;
    for (const e of eintraege) {
        const wert = an ? e.an : e.aus;
        if (wert === undefined) continue;
        if (existsState(e.id)) setState(e.id, wert);
        else log(`Alarmanlage: ${e.id} gibt es nicht, kann nicht geschaltet werden`, 'error');
    }
}

// ---------- Melder ----------
function nameAus(id) {
    const o = getObject(id);
    let n = o && o.common && o.common.name;
    if (n && typeof n === 'object') n = n.de || n.en;
    const ende = id.split('.').pop();
    return (!n || n === id || n === ende ? ende : String(n)).replace(/_/g, ' ').trim();
}

function sammleMelder() {
    const gefunden = [];
    if (CONFIG.kontaktOrdner) {
        $(`state[id=${CONFIG.kontaktOrdner}.*]`).each((id) => {
            const o = getObject(id);
            if (!o || !o.common || o.common.type !== 'boolean' || CONFIG.ausnehmen.includes(id)) return;
            const name = nameAus(id);
            gefunden.push({ name, id, gruppe: 'huelle', verzoegert: CONFIG.eingang.test(name) });
        });
    }
    // ein eigener Eintrag hat Vorrang vor dem aus dem Ordner
    const eigene = CONFIG.melder.map((m) => ({ gruppe: 'huelle', verzoegert: false, ...m }));
    return [...gefunden.filter((g) => !eigene.some((e) => e.id === g.id)), ...eigene];
}

const beteiligt = (m, mod) => m.gruppe === 'immer' || (!!mod && mod.gruppen.includes(m.gruppe));
const offene = (filter) => melder.filter((m) => filter(m) && lies(m) === true);

function aktualisiereOffen() {
    setze('offen', liste(offene((m) => m.gruppe === 'huelle').map((m) => m.name)));
}

function pruefeStoerung() {
    const s = [];
    for (const m of melder) if (lies(m) === null) s.push(`${m.name} liefert keinen Wert`);
    for (const e of CONFIG.erreichbar) {
        const st = existsState(e.id) ? getState(e.id) : null;
        if (!st || st.val === false || st.val === null) s.push(`${e.name} nicht erreichbar`);
    }
    for (const b of CONFIG.batterien) {
        const v = existsState(b.id) ? getState(b.id).val : null;
        if (v === null || Number(v) < (b.unter || 15)) s.push(v === null ? `${b.name}: Batterie unbekannt` : `${b.name}: Batterie ${v} %`);
    }
    if (!melder.length) s.push('keine Melder eingerichtet');
    const text = liste(s);
    if (text === z.stoerung) return;
    z.stoerung = text;
    setze('stoerung', text);
    protokoll(text ? `Störung: ${text}` : 'Störung behoben', text ? 'warn' : 'info');
    if (text) melde(`⚠️ Störung an der Alarmanlage: ${text}`);
}

// ---------- Zustand ----------
function setzeZustand(neu) {
    z.zustand = neu;
    setze('zustand', neu);
}
function setzeUebersprungen(ids) {
    z.uebersprungen = new Set(ids);
    setze('intern.uebersprungen', JSON.stringify([...z.uebersprungen]));
}
function setzeFrist(sekunden) {
    z.frist = sekunden ? Date.now() + sekunden * 1000 : 0;
    setze('restzeit', sekunden);
    if (sekunden) starteTakt();
}

// Läuft nur, solange eine Frist oder die Sirene aktiv ist
function starteTakt() {
    if (!takt) takt = setInterval(tick, 1000);
}
function tick() {
    const jetzt = Date.now();
    if (z.frist) {
        const rest = Math.max(0, Math.ceil((z.frist - jetzt) / 1000));
        setze('restzeit', rest);
        if (!rest) {
            z.frist = 0;
            if (z.zustand === WIRD_SCHARF) machScharf();
            else if (istScharf() && !z.ausgeloest) alarm(z.ausloeser || 'Eingang');
        }
    }
    if (z.sireneBis && jetzt >= z.sireneBis) sireneAus();
    if (!z.frist && !z.sireneBis) {
        clearInterval(takt);
        takt = null;
    }
}

function scharfschalten(m) {
    const mod = CONFIG.modi[m];
    z.ziel = m;
    setze('intern.ziel', m);
    if (mod.ausgang) {
        setzeFrist(mod.ausgang);   // zuerst die Zeit, dann der Zustand: so zeigt das Panel gleich den Countdown
        setzeZustand(WIRD_SCHARF);
        protokoll(`wird in ${mod.ausgang} s scharf (${mod.name})`);
    } else {
        machScharf();
    }
}

function machScharf() {
    const mod = CONFIG.modi[z.ziel];
    setzeFrist(0);
    const offen = offene((m) => m.gruppe !== 'immer' && beteiligt(m, mod));
    setzeUebersprungen(offen.map((m) => m.id));
    z.sireneZahl = 0;
    setzeZustand(z.ziel);
    const namen = liste(offen.map((m) => m.name));
    protokoll(mod.name + (namen ? `, übersprungen weil offen: ${namen}` : ''));
    if (namen) melde(`⚠️ ${mod.name}, aber offen und nicht überwacht: ${namen}`);
    else if (CONFIG.meldeSchalten) melde(`🔒 ${mod.name}`);
}

function unscharfschalten() {
    const war = z.ausgeloest, vorher = z.zustand;
    setzeFrist(0);
    z.ausloeser = '';
    sireneAus();
    if (war) {
        z.ausgeloest = false;
        setze('ausgeloest', false);
        schalte(CONFIG.licht, false);
    }
    setzeUebersprungen([]);
    setzeZustand(UNSCHARF);
    if (war || vorher !== UNSCHARF) {
        protokoll(war ? 'Alarm beendet, unscharf' : 'unscharf');
        if (war || CONFIG.meldeSchalten) melde(war ? '✅ Alarm beendet, Anlage unscharf' : '🔓 Unscharf');
    }
}

// ---------- Alarm ----------
function sireneAn() {
    if (z.sireneBis || z.sireneZahl >= CONFIG.sireneMaxProAlarm) return;
    z.sireneZahl++;
    z.sireneBis = Date.now() + CONFIG.sireneSekunden * 1000;
    setze('intern.sirene', true);
    schalte(CONFIG.sirene, true);
    starteTakt();
}
function sireneAus() {
    const lief = z.sireneBis || (getState(DP('intern.sirene')) || {}).val === true;
    z.sireneBis = 0;
    if (!lief) return;
    schalte(CONFIG.sirene, false);
    setze('intern.sirene', false);
}

function alarm(wer) {
    const neu = !z.ausgeloest;
    setzeFrist(0);
    if (neu) {
        z.sireneZahl = 0;
        z.ausgeloest = true;
        setze('ausgeloest', true);
        schalte(CONFIG.licht, true);
    }
    sireneAn();
    protokoll(`${neu ? 'ALARM' : 'weiterer Melder'}: ${wer}`, 'warn');
    melde(`🚨 ${neu ? 'ALARM' : 'Weiterer Melder'}: ${wer}`);
}

function melderKam(m, wert) {
    const an = ausgeloestBei(m, wert);
    if (m.gruppe === 'huelle') aktualisiereOffen();
    if (an === null) return pruefeStoerung();
    if (z.stoerung) pruefeStoerung();
    if (!an) {
        if (z.uebersprungen.has(m.id)) {
            setzeUebersprungen([...z.uebersprungen].filter((id) => id !== m.id));
            protokoll(`${m.name} ist wieder zu und wird überwacht`);
        }
        return;
    }
    if (m.gruppe === 'immer') return alarm(m.name);
    if (!istScharf() || !beteiligt(m, modus()) || z.uebersprungen.has(m.id)) return;
    if (z.ausgeloest) return alarm(m.name);
    if (z.frist) {   // Eingangsverzögerung läuft: Wege im Haus sind normal, ein weiteres Fenster nicht
        if (m.gruppe === 'innen' || m.verzoegert) return;
        return alarm(m.name);
    }
    if (m.verzoegert && modus().eingang) {
        z.ausloeser = m.name;
        setzeFrist(modus().eingang);
        protokoll(`${m.name} geöffnet, ${modus().eingang} s zum Unscharfschalten`);
        return;
    }
    alarm(m.name);
}

// ---------- Befehle ----------
function befehl(wert) {
    const b = Number(wert);
    setState(DP('befehl'), wert, true);   // quittieren; die Antwort an das Panel ist „zustand“
    if (wert === null || wert === '' || (b !== UNSCHARF && !CONFIG.modi[b])) {
        protokoll(`unbekannter Befehl ${JSON.stringify(wert)} ignoriert`, 'warn');
        return;
    }
    if (b === UNSCHARF) return unscharfschalten();
    if (z.ausgeloest || istScharf()) {
        if (b === z.zustand && !z.ausgeloest) return;
        protokoll(`„${CONFIG.modi[b].name}“ abgelehnt: erst unscharf schalten`, 'warn');
        return;
    }
    scharfschalten(b);
}

// ---------- Start ----------
async function legeAn() {
    const states = { 0: 'unscharf' };
    for (const [k, m] of Object.entries(CONFIG.modi)) states[k] = m.name;
    const t = (name, type, role, def, mehr = {}) => [name, type, role, def, mehr];
    const alle = {
        befehl: t('Befehl', 'number', 'level.mode', 0, { write: true, states }),
        zustand: t('Zustand', 'number', 'value', 0, { states: { ...states, 9: 'wird scharf' } }),
        ausgeloest: t('Alarm ausgelöst', 'boolean', 'sensor.alarm', false),
        restzeit: t('Restzeit', 'number', 'value.interval', 0, { unit: 's' }),
        offen: t('Offene Fenster und Türen', 'string', 'text', ''),
        stoerung: t('Störung', 'string', 'text', ''),
        protokoll: t('Protokoll', 'string', 'json', '[]'),
        'intern.ziel': t('Modus nach der Ausgangsverzögerung', 'number', 'value', 0),
        'intern.uebersprungen': t('Übersprungene Melder', 'string', 'json', '[]'),
        'intern.sirene': t('Sirene läuft', 'boolean', 'indicator', false),
    };
    for (const [id, [name, type, role, def, mehr]] of Object.entries(alle)) {
        if (existsState(DP(id))) continue;
        await createStateAsync(DP(id), def, false, { name, type, role, def, read: true, write: false, ...mehr });
        setState(DP(id), def, true);
    }
}

function json(name, sonst) {
    try {
        return JSON.parse(getState(DP(name)).val) || sonst;
    } catch {
        return sonst;
    }
}

// Nach einem Neustart dort weitermachen, wo die Anlage stand
function weitermachen() {
    const wert = (n) => (getState(DP(n)) || {}).val;
    const zustand = Number(wert('zustand')) || 0, rest = Number(wert('restzeit')) || 0;
    z.protokoll = json('protokoll', []);
    z.stoerung = wert('stoerung') || '';
    z.ziel = Number(wert('intern.ziel')) || 0;
    z.uebersprungen = new Set(json('intern.uebersprungen', []));
    z.zustand = zustand === WIRD_SCHARF || CONFIG.modi[zustand] ? zustand : UNSCHARF;
    z.ausgeloest = wert('ausgeloest') === true;
    sireneAus();   // falls sie beim Beenden noch lief

    if (z.zustand === WIRD_SCHARF) {
        if (CONFIG.modi[z.ziel]) scharfschalten(z.ziel);
        else setzeZustand(UNSCHARF);
    } else if (istScharf()) {
        protokoll(`Neustart, weiter: ${modus().name}${z.ausgeloest ? ', Alarm steht noch an' : ''}`);
        const offen = offene((m) => m.gruppe !== 'immer' && beteiligt(m, modus()) && !z.uebersprungen.has(m.id));
        if (!z.ausgeloest) {
            // lief gerade die Eingangsverzögerung, bekommt man wenigstens noch 10 s
            if (rest && offen.every((m) => m.verzoegert || m.gruppe === 'innen')) setzeFrist(Math.max(rest, 10));
            else if (offen.length) alarm(`${liste(offen.map((m) => m.name))} (während des Neustarts)`);
            else setzeFrist(0);
        }
    } else {
        setzeFrist(0);
        setzeZustand(z.zustand);
    }
    setze('ausgeloest', z.ausgeloest);
}

async function start() {
    await legeAn();
    melder = sammleMelder();
    log(`Alarmanlage: ${melder.length} Melder`
        + melder.map((m) => `\n  ${m.name} [${m.gruppe}${m.verzoegert ? ', verzögert' : ''}] ${m.id} = ${
            { true: 'OFFEN/AUSGELÖST', false: 'in Ruhe', null: 'KEIN WERT' }[lies(m)]}`).join(''));

    weitermachen();
    for (const m of melder) {
        if (existsState(m.id)) on({ id: m.id, change: 'ne' }, (obj) => melderKam(m, obj.state.val));
        // Rauch oder Wasser können schon beim Start anstehen
        if (m.gruppe === 'immer' && lies(m) === true && !z.ausgeloest) alarm(m.name);
    }
    on({ id: DP('befehl'), change: 'any', ack: false }, (obj) => befehl(obj.state.val));
    aktualisiereOffen();
    pruefeStoerung();
    schedule('*/5 * * * *', pruefeStoerung);
}

onStop((fertig) => {
    if (z.sireneBis) schalte(CONFIG.sirene, false);   // „intern.sirene“ bleibt stehen, der nächste Start räumt auf
    fertig();
}, 2000);

start().catch((e) => log(`Alarmanlage startet nicht: ${e.message}`, 'error'));
