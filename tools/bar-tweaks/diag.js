// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
/*
 * The driving mode check: what the car reports about its driving mode and the cluster's view, for the app's second page.
 * READ ONLY: it subscribes to two status notifications and calls their getters, nothing else, and only while the page
 * is open.
 *   FES 0xB50D       statusFESVehicleDynamicSwitchHMI, notifier 0x8025, getter 37: byte 0 the actual driving mode, byte 5
 *                    the display mode
 *   Vehicle2 0xB519  statusDisplayKombi, notifier 0x807C, getter 124: byte 0 the cluster's view (1 standard, 2 M view,
 *                    3 M view plus, 15 not filled in)
 */
const { spawn } = require('child_process');

const FES = 0xb50d, FES_EV = 0x8025, KOMBI = 0xb519, KOMBI_EV = 0x807c;
const SUBS = ['sub 0xb50d 1 1 1 0x8025', 'sub 0xb519 1 1 1 0x807c'];
const READS = [['call 0xb50d 1 37 1', FES, FES_EV], ['call 0xb519 1 124 1', KOMBI, KOMBI_EV]];
const HEX = /^([0-9a-f]{2})+$/i;
const KEEP = 6;                                  // rows of the page
const TIMES = { poll: 1000, settle: 1500, restart: 5000 };

/* one message of the car into v; false: not one of ours */
function take(v, svc, ev, hex) {
    if (!HEX.test(hex || '')) return false;
    const b = Buffer.from(hex, 'hex');
    if (svc === FES && ev === FES_EV) {
        v.mode = b[0];
        v.display = b.length > 5 ? b[5] : null;
        v.fesRaw = hex.slice(0, 32);
    } else if (svc === KOMBI && ev === KOMBI_EV) {
        v.view = b[0];
        v.kombiRaw = hex.slice(0, 32);
    } else return false;
    return true;
}
/* a settled reading into the list: each combination once, the newest last */
function remember(seen, v) {
    if (typeof v.mode !== 'number') return seen;
    const row = { mode: v.mode, display: v.display, view: v.view };
    const is = (r) => r.mode === row.mode && r.display === row.display && r.view === row.view;
    return seen.filter((r) => !is(r)).concat(row).slice(-KEEP);
}

/* start() / stop() / state(); changed() after every new reading */
function create(hmictl, log, changed, times) {
    const T = Object.assign({}, TIMES, times);
    let child = null, wanted = false, v = null, seen = [], poll = null, settle = null, again = null;

    const fresh = () => ({ mode: null, display: null, view: null, fesRaw: null, kombiRaw: null });
    function got(svc, ev, hex) {
        const before = JSON.stringify(v);
        if (!take(v, svc, ev, hex) || JSON.stringify(v) === before) return;
        log(`check: mode ${v.mode} display ${v.display} cluster view ${v.view} (${v.fesRaw} / ${v.kombiRaw})`);
        clearTimeout(settle);                                                    // the two come one after the other
        settle = setTimeout(() => { seen = remember(seen, v); changed(); }, T.settle);
        changed();
    }
    function run() {
        const c = child = spawn(hmictl, ['serve'], { stdio: ['pipe', 'pipe', 'ignore'] });
        const queue = [];                                                        // one line out, one answer back, in order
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
                    next();
                }
            }
        });
        const ended = () => {
            if (child !== c) return;
            child = null;
            clearInterval(poll);
            if (wanted) again = setTimeout(run, T.restart);
        };
        c.on('error', (e) => { log(`check: hmictl: ${e.message}`); ended(); });
        c.on('exit', ended);
        c.stdin.on('error', () => {});
        SUBS.forEach((l) => queue.push([l]));
        const read = () => { if (!queue.length) READS.forEach((q) => queue.push(q)); next(); };
        next();
        poll = setInterval(read, T.poll);
    }
    return {
        start() {
            if (wanted) return;
            wanted = true;
            v = fresh(); seen = [];
            run();
            changed();
        },
        stop() {
            if (!wanted) return;
            wanted = false;
            [settle, again].forEach(clearTimeout);
            clearInterval(poll);
            const c = child;
            child = null;
            if (c) c.kill();
            changed();
        },
        state: () => (wanted ? Object.assign({ seen }, v) : null),
    };
}

module.exports = { create, take, remember, SUBS, READS };
