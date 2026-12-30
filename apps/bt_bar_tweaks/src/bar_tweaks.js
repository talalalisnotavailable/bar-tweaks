// SPDX-License-Identifier: GPL-3.0-or-later
// App lifecycle modelled on robertn_waze_cluster, Copyright (C) 2026 Robert Nisipeanu.
'use strict';
/* The pages of the bar-tweaks tool: four ticks for the climate bar's shortcuts, one for the mirrored seat heating, one for
 * bringing the phone's map back on the head-up display (with what the tool sees of it below), and a
 * second page with the driving mode the car reports (read only; the tool reads it only while that page shows). All
 * state is the tool's; a press sends the whole choice and the tool's answer decides what the page shows. */
const net = require('net');
const OnlineApp = require('oap-sdk/src/core/OnlineApp.js');
const logging = require('oap-sdk/src/logging/logging');

const log = logging.getSDKLogger();
const CTL = process.env.BT_CTL || '/run/bar-tweaks/ctl.sock';
const PAGE = 'ST_OnlineApps_BarTweaks', CHECK_PAGE = 'ST_OnlineApps_BarTweaksCheck';
const SLOTS = ['btSlot1', 'btSlot2', 'btSlot3', 'btSlot4'];
const MIRROR = 'btMirror', STATUS = 'btStatus', CHECK = 'btCheck', HUD = 'btHud', HUD_TEXT = 'btHudText', HUD_HEARS = 'btHudHears';
const CHECK_ROWS = ['btCheckMode', 'btCheckDisplay', 'btCheckView', 'btCheckRaw1', 'btCheckRaw2', 'btCheckHead', 'btCheckSeen1', 'btCheckSeen2',
    'btCheckSeen3', 'btCheckSeen4', 'btCheckSeen5', 'btCheckSeen6'];
const HIDE_SETTLE_MS = 700;                      // from one page to the other neither shows for a moment
const MODES = { 1: 'Sport', 2: 'Sport Plus', 3: 'Sport Individual', 4: 'Comfort', 5: 'Comfort Plus', 6: 'Comfort Individual', 7: 'Eco Pro',
    8: 'Eco Pro Plus', 9: 'Eco Pro Individual', 10: 'Adaptive' };
const VIEWS = { 1: 'standard', 2: 'M view', 3: 'M view plus', 15: 'not reported' };
const named = (names, v) => (typeof v !== 'number' ? 'no answer' : `${names[v] || 'unknown'} (${v})`);
/* the check page's rows from the tool's state */
function checkRows(st) {
    const c = st && st.check, out = CHECK_ROWS.map(() => '');
    if (!st) out[0] = 'Connecting…';
    else if (c === undefined) out[0] = 'Update Bar Tweaks service in the Store first';
    else if (!c) out[0] = 'Stopped: go back and open this page again';
    else {
        out[0] = `Actual mode: ${named(MODES, c.mode)}`;
        out[1] = `Display mode: ${named(MODES, c.display)}`;
        out[2] = `Cluster view: ${named(VIEWS, c.view)}`;
        out[3] = `Raw mode: ${c.fesRaw || '-'}`;
        out[4] = `Raw cluster: ${c.kombiRaw || '-'}`;
        out[5] = 'Seen so far (actual / display / cluster):';
        c.seen.forEach((r, i) => { out[6 + i] = `${named(MODES, r.mode)} / ${named(MODES, r.display)} / ${typeof r.view === 'number' ? r.view : '-'}`; });
    }
    return out;
}
const isTrue = (v) => v === true || v === 'true' || v === 1 || v === '1';

class BarTweaksApp extends OnlineApp {
    constructor() {
        super();
        this._btComp = {};
        this._btShown = {};
        this._btState = null;
        this._btPressed = {};
        this._btVisible = false;
        this._btPages = { main: false, check: false };
        this._btEnding = null;
        this.on('initialized', () => this._btStart().catch((e) => log.error(`start failed: ${e && e.message}`)));
        this.on('shutdown', () => this._btEnd());
        this.on('error', (e) => log.warn(`OnlineApp error: ${e && e.message}`));
        this.on('entryPointExecute', (uuid) => this._btOpen(uuid));
        this.on('changeVisibility', (d) => { if (d && d.visible === false) { this._btPages = { main: false, check: false }; this._btSetVisible(false); this._btWatch(); } });
    }

    async _btStart() {
        if (!this.rhmiApplication) return this.initialized();
        const rhmi = this.rhmiApplication;
        this._btPage = rhmi.getByName(PAGE);
        this._btCheckPage = rhmi.getByName(CHECK_PAGE);
        SLOTS.concat(MIRROR, STATUS, CHECK, HUD, HUD_TEXT, HUD_HEARS, CHECK_ROWS).forEach((n) => {
            this._btComp[n] = rhmi.getByName(n);
            if (!this._btComp[n]) throw new Error(`uiDescription lacks ${n}`);
        });
        SLOTS.forEach((n, i) => this._btComp[n].on('action', () => this._btPress(n, (s) => { s.hidden[i] = !s.hidden[i]; })));
        this._btComp[MIRROR].on('action', () => this._btPress(MIRROR, (s) => { s.mirror = !s.mirror; }));
        this._btComp[HUD].on('action', () => this._btPressHud());
        this._btComp[CHECK].on('action', () => Promise.resolve(rhmi.openState(CHECK_PAGE)).catch((e) => log.warn(`open check: ${e && e.message}`)));
        this._btPage.on('visible', (e) => this._btPageVisible('main', isTrue(e && e.visible)));
        this._btCheckPage.on('visible', (e) => this._btPageVisible('check', isTrue(e && e.visible)));
        rhmi.on('restoreHmi', () => { this._btShown = {}; this._btRender(); });
        await Promise.all([this._btPage.updateResources(), this._btCheckPage.updateResources()]);
        this._btConnect();
        this._btRender();

        const mine = ((this.appDescription && this.appDescription.application.entryPoints) || []).map((d) => d.uuid);
        const entry = this.getEntryPoints().find((ep) => mine.includes(ep.getDescription().uuid));
        if (!entry) throw new Error('no entry point handed over by the manager');
        await entry.init();
        await rhmi.mapEntryState(entry.getDescription().uuid, this._btPage);
        await entry.setAvailability('ENABLED');

        const vis = this.getVisibilityData && this.getVisibilityData();
        const front = ['ENTRY_POINT', 'LUM', 'BOOKMARK', 'START_WIDGET', 'TRIGGER_HMI', 'SPEECH_COMMAND']
            .includes((vis && vis.reason) || this.startReason);
        if (front) this.registerActive();       // before initialized(), so that the manager keeps the app running
        await this.initialized();
        this._btReady = true;
        if (front) this._btSetVisible(true);
        const last = this.getLastExecutedEntryPointUuid && this.getLastExecutedEntryPointUuid();
        return last ? this._btOpen(last) : undefined;
    }

    _btOpen(uuid) {
        if (this._btEnding || !this.rhmiApplication || !uuid) return Promise.resolve();
        this._btSetVisible(true);
        return Promise.resolve(this.rhmiApplication.openEntryState(uuid)).catch((e) => log.warn(`open: ${e && e.message}`));
    }

    /* one page shown or hidden: the app is hidden once neither has shown for HIDE_SETTLE_MS */
    _btPageVisible(page, on) {
        this._btPages[page] = on;
        clearTimeout(this._btHide);
        if (on) this._btSetVisible(true);
        else if (!this._btPages.main && !this._btPages.check) this._btHide = setTimeout(() => this._btSetVisible(false), HIDE_SETTLE_MS);
        this._btWatch();
    }

    /* the tool reads the driving mode only while the check page shows */
    _btWatch() {
        const on = this._btPages.check;
        if (!this._btSock || this._btWatching === on) return;
        this._btWatching = on;
        this._btSock.write(JSON.stringify({ op: 'check', on }) + '\n');
    }

    _btSetVisible(on) {
        if (this._btEnding || this._btVisible === on) return;
        this._btVisible = on;
        if (!this._btReady) return;
        (on ? [this.registerActive(), this.registerHmiVisible()] : [this.unregisterHmiVisible(), this.registerInactive()])
            .forEach((p) => Promise.resolve(p).catch((e) => log.warn(`app status: ${e && e.message}`)));
    }

    /* ---- the tool ---- */
    _btConnect() {
        if (this._btEnding) return;
        const s = net.connect(CTL);
        let buf = '';
        s.setEncoding('utf8');
        s.on('connect', () => { this._btSock = s; this._btWatching = false; this._btWatch(); });
        s.on('data', (d) => {
            buf += d;
            for (let n; (n = buf.indexOf('\n')) >= 0; buf = buf.slice(n + 1)) {
                let m = null;
                try { m = JSON.parse(buf.slice(0, n)); } catch (e) { continue; }
                if (m && m.state) { this._btState = m.state; this._btRender(); }
            }
        });
        s.on('error', () => {});
        s.on('close', () => {
            this._btSock = null;
            this._btState = null;
            this._btRender();
            this._btRetry = setTimeout(() => this._btConnect(), 2000);
        });
    }

    _btPress(name, change) {
        const now = Date.now();
        if (now - (this._btPressed[name] || 0) < 400) return;     // one press can arrive twice
        this._btPressed[name] = now;
        delete this._btShown[`${name}:eParam_RowSelected`];       // the HMI ticks the box itself; the tool's answer decides
        const st = this._btState;
        if (!this._btSock || !st || !st.ready) { this._btRender(); return; }
        const s = { hidden: st.slots.map((x) => x.hidden), mirror: st.mirror };
        change(s);
        st.slots.forEach((x, i) => { x.hidden = s.hidden[i]; }); // a second press builds on this one
        st.mirror = s.mirror;
        this._btSock.write(JSON.stringify({ op: 'set', hidden: s.hidden, mirror: s.mirror }) + '\n');
    }

    _btPressHud() {
        const now = Date.now(), h = this._btState && this._btState.hud;
        if (now - (this._btPressed[HUD] || 0) < 400) return;
        this._btPressed[HUD] = now;
        delete this._btShown[`${HUD}:eParam_RowSelected`];
        if (!this._btSock || !h) { this._btRender(); return; }
        h.on = !h.on;
        this._btSock.write(JSON.stringify({ op: 'hud', on: h.on }) + '\n');
    }

    /* ---- the page ---- */
    _btSet(name, key, value, write) {
        const k = `${name}:${key}`;
        if (this._btShown[k] === value) return;
        this._btShown[k] = value;
        Promise.resolve().then(write).catch((e) => { delete this._btShown[k]; log.warn(`${k}: ${e && e.message}`); });
    }
    _btCell(name, cell, value, type) { this._btSet(name, cell, value, () => this._btComp[name].setValue(0, cell, value, type)); }
    _btEnable(name, on) {
        const c = this._btComp[name];
        this._btSet(name, 'enabled', on, () => (c.setEnabled ? c.setEnabled(on) : c.setProperty('Enabled', on ? 1 : 0, 'UInt')));
    }
    _btRender() {
        if (!this._btComp[STATUS]) return;
        const st = this._btState, on = !!st && st.ready;
        SLOTS.forEach((n, i) => {
            const s = st && st.slots[i];
            this._btCell(n, 'Text', `Shortcut ${i + 1}${s && s.title ? `: ${s.title}` : ''}`, 'Text');
            this._btCell(n, 'eParam_RowSelected', !!s && !s.hidden, 'Bool');
            this._btEnable(n, on);
        });
        const why = on ? st.mirrorWhy : null;
        this._btCell(MIRROR, 'Text', `Mirror seat heating${why && !st.busy ? ` (${why})` : ''}`, 'Text');
        this._btCell(MIRROR, 'eParam_RowSelected', !!st && st.mirror, 'Bool');
        this._btEnable(MIRROR, on && (!why || st.busy));
        const h = st && st.hud;
        this._btCell(HUD, 'Text', `Bring the HUD map back${st && !h ? ' (update Bar Tweaks service first)' : ''}`, 'Text');
        this._btCell(HUD, 'eParam_RowSelected', !!h && h.on, 'Bool');
        this._btEnable(HUD, !!h);
        this._btCell(HUD_TEXT, 'Text', h && h.on ? `${h.text || 'Starting…'}${h.count ? ` · brought back ${h.count}×` : ''}` : '', 'Text');
        this._btCell(HUD_HEARS, 'Text', h && h.on ? `Wheel: ${h.wheel ? 'heard' : 'not heard yet'} · Calls: ${h.call}` : '', 'Text');
        this._btCell(CHECK, 'Text', 'Driving mode check', 'Text');
        checkRows(st).forEach((t, i) => this._btCell(CHECK_ROWS[i], 'Text', t, 'Text'));
        this._btCell(STATUS, 'Text', !st ? 'Connecting…' : st.why || st.error || (st.busy ? 'Restarting Overlays…' : 'Ready'), 'Text');
    }

    _btEnd() {
        if (this._btEnding) return this._btEnding;
        [this._btRetry, this._btHide].forEach(clearTimeout);
        this._btEnding = Promise.resolve();
        if (this._btSock) this._btSock.destroy();
        this._btEnding = Promise.resolve(this.destroyBundles && this.destroyBundles())
            .catch((e) => log.info(`destroyBundles: ${e && e.message}`)).then(() => process.exit(0));
        return this._btEnding;
    }
}

new BarTweaksApp().start().catch((e) => log.error(`bar_tweaks failed to start: ${e && e.message}`));
