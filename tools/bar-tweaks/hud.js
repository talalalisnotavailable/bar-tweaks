// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
/*
 * Brings the phone's map back on the head-up display (iDrive 8, with Maps on cluster).
 *
 * When BMW shows a list on the HUD the cluster takes the map's place back and never shows that map again, however long
 * it stays offered; a map offered anew is shown at once. So: once the map is lost, and nothing else seems to use the HUD,
 * Maps on cluster is told to turn its HUD map off and on again, by the command its own "Show on" uses. Only the running
 * map changes: its saved settings, CarPlay and the map on the cluster are not touched.
 *
 * What it goes by (read only):
 *   STATUS    Maps on cluster's status file: hud 1 and hud_state "starting" is a map offered and not shown
 *   the wheel SteeringWheelPushButton 0xB505, 0x8005 the menu button, 0x8007 the roller's steps (127: none), 0x8008 its
 *             press: a list is in use for as long as these come
 *   calls     ConnectivityAggregator.aggregatedCallState: 0 none, 1 ringing, 2 active, 3 dialling, 4 held. Its numbers
 *             come from the car's own catalogue; a car without it does without
 *
 *   node hud.js --ids <catalogue>     prints the numbers of both (its own process: the catalogue is some MB of JSON)
 */
const fs = require('fs');
const net = require('net');
const { execFile, spawn } = require('child_process');

const DELAYS = [5000, 10000, 20000, 40000, 60000];      // quiet time before each try in a row; then it gives up
const HELD_MS = 10000;                                  // shown this long: the tries start over
const CALL_MS = 90000;                                  // ringing or dialling longer than this: its end was lost
const TIMES = { poll: 500, stale: 10000, offMin: 1000, answer: 3000, busy: 5000, restart: 5000, callPoll: 5000, delays: DELAYS, held: HELD_MS, call: CALL_MS };
const CALLS = ['none', 'ringing', 'active', 'dialling', 'held'];

const WHEEL_IF = 'de.bmw.infotainment.controlelements.SteeringWheelPushButton';
const CALL_IF = 'de.bmw.infotainment.connectivity.telephony.ConnectivityAggregator';
const WHEEL_DEFAULT = { svc: 0xb505, inst: 1, major: 1, menu: { ev: 0x8005, group: 1 }, steps: { ev: 0x8007, group: 1 }, press: { ev: 0x8008, group: 1 } };

/* ---- the car's catalogue (pure) ---- */
function numbers(db, iface, want) {
    const i = ((db && db.interfaces) || {})[iface], inst = ((db && db.instanceIDs) || {})[iface] || {};
    const id = inst['1'] !== undefined ? inst['1'] : inst[Object.keys(inst)[0]];
    if (!i || !(i.serviceId > 0) || typeof id !== 'number') return null;
    const out = { svc: i.serviceId, inst: id, major: (i.version && i.version.major) || 0 };
    Object.keys(want).forEach((k) => {
        const f = (i.fields || {})[want[k]], n = f && f.notifier;
        if (!f) return;
        out[k] = { ev: n && n.id, group: n && (n.eventgroups || [1])[0], get: f.getter && f.getter.id };
    });
    return Object.keys(want).some((k) => out[k]) ? out : null;
}
const idsOf = (db) => ({ wheel: numbers(db, WHEEL_IF, { menu: 'statusSpecialFunctionButton', steps: 'statusRotarySteps', press: 'statusRotaryPress' }),
    call: numbers(db, CALL_IF, { state: 'aggregatedCallState' }) });

/* the helper's lines for them */
const hex = (n) => `0x${n.toString(16)}`;
function subs(n, keys) {
    const groups = {};
    keys.forEach((k) => { if (n[k] && n[k].ev) (groups[n[k].group] = groups[n[k].group] || []).push(hex(n[k].ev)); });
    return Object.keys(groups).map((g) => `sub ${hex(n.svc)} ${n.inst} ${n.major} ${g} ${groups[g].join(' ')}`);
}

/* ---- what the car says (pure) ---- */
/* a message of the wheel: true when it is being used (not when a button is let go, at rest or invalid) */
function wheelUsed(w, ev, b) {
    if (!b.length) return false;
    if (w.steps && ev === w.steps.ev) return b[0] !== 127 && b[0] !== 255;
    return ((w.menu && ev === w.menu.ev) || (w.press && ev === w.press.ev)) ? b[0] === 1 : false;
}
/* the call state, one byte (or wider, big-endian); null: not understood */
function callOf(b) {
    if (!b.length || b.length > 4) return null;
    const v = b.readUIntBE(0, b.length);
    return v < CALLS.length ? v : null;
}
/* the HUD map as Maps on cluster reports it */
function mapOf(st) {
    if (!st) return 'none';
    if (st.hud !== 1) return 'off';
    return st.hud_state === 'showing' ? 'showing' : st.hud_state === 'starting' ? 'lost' : 'idle';
}

/* ---- when to act (pure: every call has the time) ---- */
function decider(T) {
    let lostAt = null, shownAt = null, tries = 0, last = -Infinity, wheelAt = -Infinity, callAt = -Infinity, call = null, callSince = 0;
    const calling = (now) => (call === 1 || call === 3) && now - callSince < T.call;
    return {
        wheel(now) { wheelAt = now; },
        call(v, now) { if (v !== call) { if (calling(now)) callAt = now; call = v; callSince = now; } },
        acted(now) { last = now; tries++; },
        /* map -> 'act', or why not */
        step(map, now) {
            if (map !== 'lost') {
                if (map === 'showing') {
                    if (lostAt !== null || shownAt === null) shownAt = now;
                    if (now - shownAt >= T.held) tries = 0;
                } else { tries = 0; shownAt = null; }
                lostAt = null;
                return map;
            }
            if (lostAt === null) lostAt = now;
            if (tries && wheelAt > last) tries = 0;                              // the driver did it again: not a map that won't stay
            if (calling(now)) { callAt = now; return 'call'; }
            if (tries >= T.delays.length) return 'gaveup';
            return now - Math.max(lostAt, last, wheelAt, callAt) >= T.delays[tries] ? 'act' : 'waiting';
        },
    };
}

/* ---- the HUD map off and on again ----
 * One client at a time: while the Maps on cluster app is open it is that one, and we are told "busy". Once "off" is sent,
 * "on" is owed until the status says so: the mark (a file) keeps that over a restart of this service. */
function switcher(sock, mark, T, log) {
    let running = null;
    const owed = () => fs.existsSync(mark);
    const own = (on) => { try { if (on) fs.writeFileSync(mark, ''); else fs.unlinkSync(mark); } catch (e) { if (on) throw e; } };

    /* fn(status, send, end) for every status line; -> what it ended with */
    function talk(ms, fn) {
        return new Promise((res) => {
            const s = net.connect(sock);
            let buf = '', over = false;
            const end = (r) => { if (over) return; over = true; clearTimeout(timer); s.destroy(); res(r); };
            const timer = setTimeout(() => end('gone'), ms);
            s.setEncoding('utf8');
            s.on('error', () => end('gone'));
            s.on('close', () => end('gone'));
            s.on('data', (d) => {
                buf += d;
                for (let n; !over && (n = buf.indexOf('\n')) >= 0; buf = buf.slice(n + 1)) {
                    let m = null;
                    try { m = JSON.parse(buf.slice(0, n)); } catch (e) { continue; }
                    if (!m || m.ev !== 'status') continue;
                    if (m.reason === 'busy' && m.state === 'error') end('busy');
                    else fn(m, (on) => s.write(`{"cmd":"hud","on":"${on}"}\n`), end);
                }
            });
        });
    }
    /* "on", when it is owed */
    async function settle() {
        let sent = false;
        const r = await talk(T.answer, (m, send, end) => {
            if (m.hud === 1) end('done'); else if (!sent) { sent = true; send(1); }
        });
        if (r === 'done') own(false);
        return r;
    }
    async function again() {
        if (owed()) return settle();
        let offAt = 0, onSent = false;
        return talk(T.answer * 2, (m, send, end) => {
            if (!offAt) {
                if (mapOf(m) !== 'lost') { end('changed'); return; }
                own(true);
                send(0);
                offAt = Date.now();
            } else if (!onSent) {
                if (m.hud === 0 && Date.now() - offAt >= T.offMin) { onSent = true; send(1); }
            } else if (m.hud === 1) { own(false); end('done'); }
        });
    }
    const one = (f) => { if (!running) { const p = f().catch((e) => { log(`hud map: ${e.message}`); return 'gone'; }); running = p; p.then(() => { running = null; }); } return running; };
    return { owed, settle: () => one(settle), again: () => one(again), running: () => !!running };
}

/* ---- the whole: set(on) / state() / pending(); changed() after every change of the state ---- */
function create(o) {
    const T = Object.assign({}, TIMES, o.times), log = o.log;
    const clock = () => { const t = process.hrtime(); return t[0] * 1000 + t[1] / 1e6; };
    const sw = switcher(o.socket, o.mark, T, log);
    let on = false, timer = null, D = null, ids = null, child = null, again = null, calls = null, text = '', heard = false, call = null, odd = false, nextTry = 0, count = 0;

    function status() {
        try {
            if (Date.now() - fs.statSync(o.status).mtime.getTime() > T.stale) return null;
            return JSON.parse(fs.readFileSync(o.status, 'utf8'));
        } catch (e) { return null; }
    }
    const say = (t) => { if (t !== text) { text = t; o.changed(); } };
    const TEXT = { none: 'Maps on cluster is not running', off: 'HUD map is off in Maps on cluster', idle: 'No map from the phone', showing: 'HUD map is showing',
        waiting: 'HUD map lost: waiting until the wheel is left alone', call: 'HUD map lost: waiting for the call', gaveup: 'HUD map lost: gave up, use the wheel to try again',
        busy: 'HUD map lost: close the Maps on cluster app first' };

    function tick() {
        if (sw.running()) return;
        const now = clock();
        if (sw.owed()) {
            if (now < nextTry) return;
            nextTry = now + 2000;
            sw.settle().then((r) => { if (r === 'done') log('hud map: on again'); });
            return;
        }
        if (!on) { clearInterval(timer); timer = null; return; }
        const w = D.step(mapOf(status()), now);
        if (w !== 'act') { say(TEXT[w]); return; }
        if (now < nextTry) return;
        sw.again().then((r) => {
            const t = clock();
            if (r === 'done') { count++; D.acted(t); log(`hud map: lost, off and on again (${count})`); o.changed(); }
            else if (r === 'busy') { nextTry = t + T.busy; say(TEXT.busy); }
            else if (r !== 'changed') { nextTry = t + T.busy; log(`hud map: Maps on cluster: ${r}`); }
        });
    }

    function got(svc, ev, h) {
        if (!/^([0-9a-f]{2})+$/i.test(h || '') || !on) return;
        const b = Buffer.from(h, 'hex'), w = ids.wheel, c = ids.call;
        if (svc === w.svc && [w.menu, w.steps, w.press].some((x) => x && x.ev === ev)) {
            if (!heard) { heard = true; log(`hud map: the wheel is heard (${hex(ev)} ${h})`); o.changed(); }
            if (wheelUsed(w, ev, b)) D.wheel(clock());
        } else if (c && svc === c.svc && ev === c.state.ev) {
            const v = callOf(b);
            if (v === null) { if (!odd) { odd = true; log(`hud map: call state not understood: ${h.slice(0, 32)}`); } return; }
            if (v !== call) { call = v; log(`hud map: phone ${CALLS[v]}`); D.call(v, clock()); o.changed(); }
        }
    }
    /* the helper: one line out, one answer back, in order; "ev" lines are notifications */
    function listen() {
        const c = child = spawn(o.hmictl, ['serve'], { stdio: ['pipe', 'pipe', 'ignore'] });
        const queue = subs(ids.wheel, ['menu', 'steps', 'press']).map((l) => [l]);
        const C = ids.call, read = C && C.state && C.state.get ? [`call ${hex(C.svc)} ${C.inst} ${C.state.get} ${C.major}`, C.svc, C.state.ev] : null;
        if (C) subs(C, ['state']).forEach((l) => queue.push([l]));
        if (read) queue.push(read);
        let buf = '', asked = null;
        const next = () => { if (!asked && queue.length) { asked = queue.shift(); c.stdin.write(asked[0] + '\n'); } };
        c.stdout.setEncoding('utf8');
        c.stdout.on('data', (d) => {
            if (child !== c) return;
            buf += d;
            for (let n; (n = buf.indexOf('\n')) >= 0; buf = buf.slice(n + 1)) {
                const w = buf.slice(0, n).trim().split(' ');
                if (w[0] === 'ev') got(parseInt(w[1], 16), parseInt(w[2], 16), w[3]);
                else if ((w[0] === 'ok' || w[0] === 'error') && asked) {
                    const q = asked;
                    asked = null;
                    if (w[0] === 'ok' && q[1]) got(q[1], q[2], w[1]);
                    else if (w[0] === 'error' && !q[1]) log(`hud map: ${q[0]}: ${w.join(' ')}`);
                    next();
                }
            }
        });
        const ended = () => {
            if (child !== c) return;
            child = null;
            clearInterval(calls);
            if (on) again = setTimeout(listen, T.restart);
        };
        c.on('error', (e) => { log(`hud map: hmictl: ${e.message}`); ended(); });
        c.on('exit', ended);
        c.stdin.on('error', () => {});
        next();
        /* a notification can be lost in a sleep; asked for only while the map waits or a call is on */
        if (read) calls = setInterval(() => { if (!queue.length && (call || /^HUD map lost/.test(text))) { queue.push(read); next(); } }, T.callPoll);
    }
    function start() {
        D = decider(T);
        heard = false; call = null; odd = false; text = ''; nextTry = 0;
        if (!timer) timer = setInterval(tick, T.poll);
        const begin = (found) => {
            if (!on || child || again) return;
            ids = { wheel: (found && found.wheel) || WHEEL_DEFAULT, call: (found && found.call && found.call.state) ? found.call : null };
            log(`hud map: wheel ${hex(ids.wheel.svc)}${found && found.wheel ? '' : ' (not in the catalogue)'}, calls ${ids.call ? hex(ids.call.svc) : 'not on this car'}`);
            listen();
            o.changed();
        };
        if (ids) begin(ids); else {
            execFile(process.execPath, [__filename, '--ids', o.catalogue], { timeout: 60000 }, (e, out) => {
                let f = null;
                try { f = JSON.parse(out); } catch (x) { log(`hud map: catalogue: ${(e && e.message) || x.message}`); }
                begin(f);
            });
        }
    }
    if (sw.owed()) timer = setInterval(tick, T.poll);                            // ended between off and on
    return {
        set(v) {
            if (v === on) return;
            on = v;
            clearTimeout(again); again = null;
            if (on) start(); else {
                clearInterval(calls);
                const c = child;
                child = null;
                if (c) c.kill();
                text = '';                                                       // tick() ends by itself, after an owed "on"
            }
            o.changed();
        },
        state: () => ({ on, text, count, wheel: heard, call: ids && !ids.call ? 'not on this car' : call === null ? 'not heard yet' : CALLS[call] }),
        pending: () => sw.running() || sw.owed(),
    };
}

module.exports = { create, decider, switcher, idsOf, subs, wheelUsed, callOf, mapOf, WHEEL_DEFAULT, TIMES };
if (require.main === module && process.argv[2] === '--ids') process.stdout.write(JSON.stringify(idsOf(JSON.parse(fs.readFileSync(process.argv[3], 'utf8')))));
