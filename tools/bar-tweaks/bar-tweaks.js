// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
/*
 * bar-tweaks: hides single shortcuts of the Overlays climate bar (iDrive 8) and can move the left-hand seat heating
 * button to the outer side of its temperature, so both sides mirror each other (right-hand drive). Root service, Node 8.
 *
 * Overlays itself is not touched. It reads optional positions from "layout" in its settings file; this tool writes
 * two entries there, layout.slots and layout.buttons, while Overlays is stopped (it writes the file itself while it
 * runs), and starts it again. That file is the only place the choice is kept.
 *   hidden shortcut  its position lies past the right edge of the screen
 *   mirror           the left-hand heating button sits left of the temperature. The head unit still draws its own
 *                    heating icon in the old place while the heating is on, so a patch in the bar's colour covers it then
 *                    (an overlay of mgu-render of our own; see mgu-render-bar-tweaks.conf)
 *
 * Control socket (JSON lines, CTL):
 *   -> { op: 'get' } | { op: 'set', hidden: [4 x bool], mirror: bool }
 *   -> { op: 'hud', on: bool }     bringing the HUD map back (hud.js), kept in HUD_SET; off until ticked
 *   -> { op: 'check', on: bool }   the driving mode check (diag.js), as long as a client that asked is connected
 *   <- { state: { ready, why, busy, error, slots: [4 x { title, hidden }], mirror, mirrorWhy,
 *                 hud: { on, text, count, wheel, call },
 *                 check: null | { mode, display, view, fesRaw, kombiRaw, seen: [{ mode, display, view }] } } }
 *
 *   node bar-tweaks.js            the service
 *   node bar-tweaks.js --remove   takes both entries out again (before the tool is removed)
 */
const fs = require('fs');
const net = require('net');
const path = require('path');
const { execFile, spawn } = require('child_process');
const diag = require('./diag.js');
const hudmap = require('./hud.js');

const env = process.env;
const OVERLAYS = env.BT_OVERLAYS || '/var/opt/iteriodev-overlays';
const FILE = path.join(OVERLAYS, 'slots.json');
const OVERLAYS_CTL = env.BT_OVERLAYS_CTL || '/run/iteriodev-overlays/ctl.sock';
const CTL = env.BT_CTL || '/run/bar-tweaks/ctl.sock';
const STAMP = env.BT_STAMP || '/var/opt/bar-tweaks/state.json';
const HUD_SET = env.BT_HUD_SET || '/var/opt/bar-tweaks/hud.json';
const HUD = { socket: env.BT_WOC_CTL || '/dev/shm/waze-on-cluster/ctl.sock', status: env.BT_WOC_STATUS || '/run/waze-on-cluster/status.json',
    mark: env.BT_HUD_MARK || '/run/bar-tweaks-hud-off', catalogue: env.BT_CATALOGUE || '/etc/oap/someip/someip-interfaces.json' };
const CLIENT = env.MGU_RENDER_CLIENT || '/var/opt/mgu-render/current/mgu_render_client.js';
const HMICTL = env.BT_HMICTL || path.join(OVERLAYS, 'current', 'hmictl');     // Overlays' installed SOME/IP helper, run as it is
const SYSTEMCTL = env.BT_SYSTEMCTL || 'systemctl';
const UNIT = 'iteriodev-overlays.service';
const SETTLE_MS = +(env.BT_SETTLE_MS || 1200), CHECK_MS = +(env.BT_CHECK_MS || 8000);

const SCREEN_W = 2880;
const SLOTS = [1055, 1200, 1540, 1685];          // where the bar has its shortcuts
const parked = (i) => 3000 + i * 200;
// the bar's button positions on a BMW (not BMW M), named as on a left-hand drive car ("driver" is the left of the bar),
// with the left-hand heating moved outside its temperature: its icon as far from the left edge as the right-hand one's
// is from the right edge (298 px), where the head unit has a mirrored button itself
const BUTTONS = { 'driver.wheel': 0, 'driver.recirc': 120, 'driver.cool': 244, 'driver.heat': 202, 'passenger.cool': 1866,
    'passenger.heat': 2486 };
const OLD_RIGHT = 1836;                          // 0.1.0 moved the right-hand button to the inside instead
// the patch over the head unit's own icon: opaque over the icon and its line (bar px), fading out around them, as the bar
// lets the screen behind it through
const PATCH = { x: 844, y: 840, w: 186, h: 120, rgb: [1, 4, 8], fade: 12, boxes: [[916, 10, 1004, 98], [862, 97, 989, 107]] };

const log = (m) => console.log(m);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---- the settings file (pure) ---- */
function read(j) {
    const L = (j && j.layout) || {};
    const at = Array.isArray(L.slots) && L.slots.length === 4 ? L.slots : SLOTS;
    return { hidden: at.map((x) => x >= SCREEN_W), mirror: !!L.buttons && L.buttons['driver.heat'] === BUTTONS['driver.heat'] };
}
/* the positions 0.1.0 wrote */
const isOld = (j) => !!(j && j.layout && j.layout.buttons) && j.layout.buttons['passenger.heat'] === OLD_RIGHT;
function edit(j, want) {
    const out = Object.assign({}, j), L = Object.assign({}, j.layout);
    if (want.hidden.some(Boolean)) L.slots = SLOTS.map((x, i) => (want.hidden[i] ? parked(i) : x)); else delete L.slots;
    if (want.mirror) L.buttons = Object.assign({}, BUTTONS); else if (read(j).mirror || isOld(j)) delete L.buttons;
    if (Object.keys(L).length) out.layout = L; else delete out.layout;
    return out;
}
/* why the heating can't be mirrored on this car, or null */
function mirrorWhy(st) {
    if (!st) return 'Overlays is not answering';
    const set = st.settings || {}, seats = (st.car && st.car.seats) || {}, show = set.show || {};
    if (set.bar === 'm') return 'Not for BMW M cars';
    if (set.side !== 'right') return 'Right-hand drive cars only';     // else the wheel's buttons are in that place
    if (show['passenger.cool'] === 'on' || (show['passenger.cool'] !== 'off' && seats.passenger && seats.passenger.cool)) return 'Seat ventilation is in that place';
    return null;
}
/* the patch's pixels (premultiplied) */
function patchPixels() {
    const px = Buffer.alloc(PATCH.w * PATCH.h * 4);
    for (let y = 0; y < PATCH.h; y++) {
        for (let x = 0; x < PATCH.w; x++) {
            const d = Math.min.apply(null, PATCH.boxes.map((b) => Math.hypot(Math.max(b[0] - PATCH.x - x, 0, x - (b[2] - PATCH.x - 1)),
                Math.max(b[1] - y, 0, y - (b[3] - 1)))));
            const t = Math.max(0, 1 - d / PATCH.fade), a = t * t * (3 - 2 * t), o = (y * PATCH.w + x) * 4;
            for (let i = 0; i < 3; i++) px[o + i] = Math.round(PATCH.rgb[i] * a);
            px[o + 3] = Math.round(255 * a);
        }
    }
    return px;
}

/* ---- the passenger's seat heating, as the car reports it over SOME/IP (read only) ----
 * climate service 0xB511: 0x8015 the manual level (15: none), 0x8031 byte 5 the zone in AUTO, 0x802B byte 1 the level the
 * AUTO program has; or the newer 0xB09A: 0x802A, elements of 6 bytes, level first, zone (2: passenger) fifth */
const HEAT_SUBS = ['sub 0xb511 1 1 1 0x8015 0x8031 0x802b', 'sub 0xb09a 1 1 1 0x802a'];
const HEAT_READS = [['call 0xb511 1 21 1', 0xb511, 0x8015], ['call 0xb511 1 49 1', 0xb511, 0x8031], ['call 0xb09a 1 42 1', 0xb09a, 0x802a]];
function heatEvent(h, svc, ev, hex) {
    const b = Buffer.from(hex || '', 'hex');
    if (svc === 0xb09a && ev === 0x802a) {
        for (let o = 4; o + 6 <= b.length; o += 6) if (b[o + 4] === 2) h.master = b[o];
    } else if (svc === 0xb511 && ev === 0x8015 && b.length) h.manual = b[0];
    else if (svc === 0xb511 && ev === 0x8031 && b.length >= 6 && b[5] <= 1) h.auto = b[5] === 1;
    else if (svc === 0xb511 && ev === 0x802b && b.length >= 4) h.program = b[1] <= 5 ? b[1] : null;
}
/* on (true / false), or null: the car has not said */
function heatOn(h) {
    if (h.master !== undefined) return h.master > 0;
    if (h.auto && typeof h.program === 'number') return h.program > 0;
    return h.manual === undefined ? null : h.manual > 0 && h.manual < 15;
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function readFile() { return JSON.parse(fs.readFileSync(FILE, 'utf8')); }
function writeFile(text) {
    fs.writeFileSync(`${FILE}.bar-tweaks`, text);
    fs.renameSync(`${FILE}.bar-tweaks`, FILE);
}
const overlaysVersion = () => {
    try { return JSON.parse(fs.readFileSync(path.join(OVERLAYS, 'current', 'component.json'), 'utf8')).version; } catch (e) { /* below */ }
    try { return path.basename(fs.realpathSync(path.join(OVERLAYS, 'current'))); } catch (e) { return null; }
};
/* why Overlays can't be tweaked, or null */
function overlaysWhy() {
    let src;
    try { src = fs.readFileSync(path.join(OVERLAYS, 'current', 'overlays.js'), 'utf8'); } catch (e) { return 'Overlays is not installed'; }
    if (!/layoutOf\(conf\.settings, conf\.layout\)/.test(src)) return 'This Overlays version is not supported';
    return fs.existsSync(FILE) ? null : 'Change any setting in Overlays once first';
}

function systemctl(args) {
    return new Promise((res, rej) => execFile(SYSTEMCTL, args, { timeout: 60000 }, (e, out) => (e ? rej(e) : res(String(out)))));
}
const pid = () => systemctl(['show', '-p', 'MainPID', UNIT]).then((o) => +o.replace(/\D/g, ''));

/* the wanted choice into the file, with Overlays stopped; it always starts again. The old file comes back when it does
 * not stay up */
async function apply(want, checkMs) {
    await systemctl(['stop', UNIT]);
    let old = null;
    try {
        old = fs.readFileSync(FILE, 'utf8');
        writeFile(JSON.stringify(edit(JSON.parse(old), want), null, 2) + '\n');
    } finally {
        await systemctl(['start', UNIT]);
    }
    await wait(checkMs / 4);
    const a = await pid();
    await wait(checkMs * 3 / 4);
    if (a && a === await pid()) return;
    await systemctl(['stop', UNIT]).catch(() => {});
    writeFile(old);
    await systemctl(['start', UNIT]);
    throw new Error('Overlays did not start, put back');
}

/* ---- the service ---- */
function main() {
    let overlays = null, busy = false, error = null, want = null, timer = null, patch = null, patchOn = false, ops = null, helper = null, reads = null;
    const heat = {};
    const clients = new Set(), checking = new Set();
    const check = diag.create(HMICTL, log, () => push());
    const hud = hudmap.create(Object.assign({ hmictl: HMICTL, log, changed: () => push(), times: JSON.parse(env.BT_HUD_TIMES || '{}') }, HUD));
    const old = () => { try { return isOld(readFile()); } catch (e) { return false; } };
    const now = () => { try { return read(readFile()); } catch (e) { return { hidden: [false, false, false, false], mirror: false }; } };

    function state() {
        const why = overlaysWhy(), cur = want || now();
        return { state: { ready: !why, why, busy, error, mirror: cur.mirror, mirrorWhy: mirrorWhy(overlays), check: check.state(), hud: hud.state(),
            slots: cur.hidden.map((hidden, i) => ({ title: (overlays && overlays.slots && overlays.slots[i] && overlays.slots[i].title) || '', hidden })) } };
    }
    function push() { const l = JSON.stringify(state()) + '\n'; clients.forEach((c) => c.write(l)); }

    /* follows the passenger's heating: subscribed, and read again every minute (a sleep can lose a notification) */
    function listen() {
        if (helper) return;
        const c = helper = spawn(HMICTL, ['serve'], { stdio: ['pipe', 'pipe', 'ignore'] });
        const queue = [];                                                        // one line out, one answer back, in order
        let buf = '', asked = null, before = heatOn(heat);
        const next = () => { if (!asked && queue.length) { asked = queue.shift(); c.stdin.write(asked[0] + '\n'); } };
        const seen = (svc, ev, hex) => {
            heatEvent(heat, svc, ev, hex);
            const on = heatOn(heat);
            if (on !== before) { before = on; log(`passenger heating ${on ? 'on' : 'off'}`); cover(); }
        };
        c.stdout.setEncoding('utf8');
        c.stdout.on('data', (d) => {
            buf += d;
            for (let n; (n = buf.indexOf('\n')) >= 0; buf = buf.slice(n + 1)) {
                const w = buf.slice(0, n).trim().split(' ');
                if (w[0] === 'ev') seen(parseInt(w[1], 16), parseInt(w[2], 16), w[3]);
                else if ((w[0] === 'ok' || w[0] === 'error') && asked) {
                    const q = asked;
                    asked = null;
                    if (w[0] === 'ok' && q[1] && /^([0-9a-f]{2})+$/i.test(w[1] || '')) seen(q[1], q[2], w[1]);
                    next();
                }
            }
        });
        const ended = () => {
            if (helper !== c) return;
            helper = null;
            clearInterval(reads);
            setTimeout(cover, 5000);                                             // Overlays was updated, say: again
        };
        c.on('error', (e) => { log(`hmictl: ${e.message}`); ended(); });
        c.on('exit', ended);
        c.stdin.on('error', () => {});
        HEAT_SUBS.forEach((l) => queue.push([l]));
        HEAT_READS.forEach((q) => queue.push(q));
        next();
        const read = () => { if (!queue.length) HEAT_READS.forEach((q) => queue.push(q)); next(); };
        reads = setInterval(read, 60000);
    }

    /* the patch over the head unit's own left-hand heating icon, only while the button is moved and the heating is on */
    function cover() {
        const mirror = now().mirror && !!overlays, on = mirror && !busy && heatOn(heat) !== false;     // not known: covered
        if (mirror) listen();
        if (on && !patch) {
            let R;
            try { R = require(CLIENT); } catch (e) { log(`renderer client: ${e.message}`); return; }
            patch = new R.RenderClient('bar-tweaks', { info: log, warn: log, error: log });
            ops = R.imageOp(1, 0, 0, PATCH.w, PATCH.h, 0);
            patch.mode('layer');
            patch.place({ x: PATCH.x, y: PATCH.y, w: PATCH.w, h: PATCH.h, scale: 1, ox: 0, oy: 0 });
            patch.pixmap(1, PATCH.w, PATCH.h, 'rgba', 'nearest');
            patch.pixels(1, [{ x: 0, y: 0, w: PATCH.w, h: PATCH.h }], patchPixels());
            patch.on('error', (e) => log(`renderer: ${e && e.message}`));
            patch.on('closed', () => { if (patchOn) patch.show(true); });
            setInterval(() => { if (patchOn) patch.frameWords(ops); }, 1000);     // a silent app is hidden after 3 s
            patch.on('ready', () => { if (patchOn) patch.frameWords(ops); });
            patch.connect();
        }
        if (!patch || on === patchOn) return;
        patchOn = on;
        patch.claim(on ? [{ x: 0, y: 0, w: PATCH.w, h: PATCH.h }] : []);         // no taps on the covered button
        patch.show(on);
        if (on) patch.frameWords(ops);
    }

    async function run() {
        if (busy || !want) return;
        const w = want;
        if (same(w, now()) && !old()) { want = null; push(); return; }
        busy = true; error = null; cover(); push();
        try {
            await apply(w, CHECK_MS);
            if (w.mirror) {
                try { fs.writeFileSync(STAMP, JSON.stringify({ mirrorFor: overlaysVersion() }) + '\n'); } catch (e) { log(`stamp: ${e.message}`); }
            }
            log(`applied ${JSON.stringify(w)}`);
        } catch (e) { error = e.message; log(`apply: ${e.message}`); if (same(want, w)) want = null; }
        busy = false;
        if (want && same(want, w)) want = null;
        cover(); push();
        if (want) run();
    }
    function set(w) {
        want = w; error = null;
        clearTimeout(timer);
        timer = setTimeout(run, SETTLE_MS);                                      // several ticks: one restart of Overlays
        push();
    }
    /* positions of buttons fit one Overlays version and one car: anything else takes the mirroring back */
    function guard() {
        const cur = now();
        if (want || busy) return;
        if (old()) { log('positions of 0.1.0: moved over'); set({ hidden: cur.hidden, mirror: !mirrorWhy(overlays) }); return; }
        if (!cur.mirror) return;
        let stamp = null;
        try { stamp = JSON.parse(fs.readFileSync(STAMP, 'utf8')).mirrorFor; } catch (e) { /* none */ }
        const why = overlays && mirrorWhy(overlays), other = stamp !== overlaysVersion();
        if (why || other) { log(`mirroring off: ${why || 'another Overlays version'}`); set({ hidden: cur.hidden, mirror: false }); }
    }

    (function follow() {                                                         // what Overlays says, all the time
        const s = net.connect(OVERLAYS_CTL);
        let buf = '';
        s.setEncoding('utf8');
        s.on('data', (d) => {
            buf += d;
            for (let n; (n = buf.indexOf('\n')) >= 0; buf = buf.slice(n + 1)) {
                let m = null;
                try { m = JSON.parse(buf.slice(0, n)); } catch (e) { continue; }
                if (m && m.state) { overlays = m.state; guard(); cover(); push(); }
            }
        });
        s.on('error', () => {});
        s.on('close', () => { overlays = null; cover(); push(); setTimeout(follow, 2000); });
    }());

    try { fs.unlinkSync(CTL); } catch (e) { /* none yet */ }
    const srv = net.createServer((c) => {
        clients.add(c);
        let buf = '';
        c.setEncoding('utf8');
        c.on('data', (d) => {
            buf += d;
            if (buf.length > 4096) { c.destroy(); return; }
            for (let n; (n = buf.indexOf('\n')) >= 0; buf = buf.slice(n + 1)) {
                let q = null;
                try { q = JSON.parse(buf.slice(0, n)); } catch (e) { continue; }
                if (q && q.op === 'check') {
                    if (q.on === true) checking.add(c); else checking.delete(c);
                    if (checking.size) check.start(); else check.stop();
                    continue;
                }
                if (q && q.op === 'hud') {
                    if (typeof q.on !== 'boolean') continue;
                    try { fs.writeFileSync(HUD_SET, JSON.stringify({ on: q.on }) + '\n'); } catch (e) { log(`hud map: ${e.message}`); }
                    hud.set(q.on);
                    push();
                    continue;
                }
                const ok = q && q.op === 'set' && Array.isArray(q.hidden) && q.hidden.length === 4 && q.hidden.every((b) => typeof b === 'boolean') &&
                    typeof q.mirror === 'boolean' && !overlaysWhy();
                if (ok) set({ hidden: q.hidden, mirror: q.mirror && !mirrorWhy(overlays) }); else c.write(JSON.stringify(state()) + '\n');
            }
        });
        c.on('error', () => {});
        c.on('close', () => { clients.delete(c); if (checking.delete(c) && !checking.size) check.stop(); });
        c.write(JSON.stringify(state()) + '\n');
    });
    srv.on('error', (e) => log(`control socket: ${e.message}`));
    srv.listen(CTL, () => { try { fs.chmodSync(CTL, 0o666); } catch (e) { log(e.message); } });    // the app has its own uid
    try { if (JSON.parse(fs.readFileSync(HUD_SET, 'utf8')).on === true) hud.set(true); } catch (e) { /* never ticked */ }
    process.on('SIGTERM', () => {                                                // not between the HUD map's off and on (10 s at most)
        const t = Date.now(), end = () => { if (!busy && (!hud.pending() || Date.now() - t > 10000)) process.exit(0); };
        hud.set(false);
        end();
        setInterval(end, 100);
    });
}

async function remove() {
    let j;
    try { j = readFile(); } catch (e) { return; }                                // no Overlays settings: nothing of ours
    const cur = read(j);
    if (cur.mirror || cur.hidden.some(Boolean)) await apply({ hidden: [false, false, false, false], mirror: false }, CHECK_MS);
}

module.exports = { heatEvent, heatOn, patchPixels, PATCH, read, edit, isOld, mirrorWhy, SLOTS, BUTTONS };
if (require.main === module) {
    if (process.argv[2] === '--remove') remove().catch((e) => { log(e.message); process.exit(1); }); else main();
}
