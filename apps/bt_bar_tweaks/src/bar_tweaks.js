// SPDX-License-Identifier: GPL-3.0-or-later
// App lifecycle modelled on robertn_waze_cluster, Copyright (C) 2026 Robert Nisipeanu.
'use strict';
/* The page of the bar-tweaks tool: four ticks for the climate bar's shortcuts, one for the mirrored seat heating. All
 * state is the tool's; a press sends the whole choice and the tool's answer decides what the page shows. */
const net = require('net');
const OnlineApp = require('oap-sdk/src/core/OnlineApp.js');
const logging = require('oap-sdk/src/logging/logging');

const log = logging.getSDKLogger();
const CTL = process.env.BT_CTL || '/run/bar-tweaks/ctl.sock';
const PAGE = 'ST_OnlineApps_BarTweaks';
const SLOTS = ['btSlot1', 'btSlot2', 'btSlot3', 'btSlot4'];
const MIRROR = 'btMirror', STATUS = 'btStatus';
const isTrue = (v) => v === true || v === 'true' || v === 1 || v === '1';

class BarTweaksApp extends OnlineApp {
    constructor() {
        super();
        this._btComp = {};
        this._btShown = {};
        this._btState = null;
        this._btPressed = {};
        this._btVisible = false;
        this._btEnding = null;
        this.on('initialized', () => this._btStart().catch((e) => log.error(`start failed: ${e && e.message}`)));
        this.on('shutdown', () => this._btEnd());
        this.on('error', (e) => log.warn(`OnlineApp error: ${e && e.message}`));
        this.on('entryPointExecute', (uuid) => this._btOpen(uuid));
        this.on('changeVisibility', (d) => { if (d && d.visible === false) this._btSetVisible(false); });
    }

    async _btStart() {
        if (!this.rhmiApplication) return this.initialized();
        const rhmi = this.rhmiApplication;
        this._btPage = rhmi.getByName(PAGE);
        SLOTS.concat(MIRROR, STATUS).forEach((n) => {
            this._btComp[n] = rhmi.getByName(n);
            if (!this._btComp[n]) throw new Error(`uiDescription lacks ${n}`);
        });
        SLOTS.forEach((n, i) => this._btComp[n].on('action', () => this._btPress(n, (s) => { s.hidden[i] = !s.hidden[i]; })));
        this._btComp[MIRROR].on('action', () => this._btPress(MIRROR, (s) => { s.mirror = !s.mirror; }));
        this._btPage.on('visible', (e) => this._btSetVisible(isTrue(e && e.visible)));
        rhmi.on('restoreHmi', () => { this._btShown = {}; this._btRender(); });
        await this._btPage.updateResources();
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
        s.on('connect', () => { this._btSock = s; });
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
        this._btCell(STATUS, 'Text', !st ? 'Connecting…' : st.why || st.error || (st.busy ? 'Restarting Overlays…' : 'Ready'), 'Text');
    }

    _btEnd() {
        if (this._btEnding) return this._btEnding;
        clearTimeout(this._btRetry);
        this._btEnding = Promise.resolve();
        if (this._btSock) this._btSock.destroy();
        this._btEnding = Promise.resolve(this.destroyBundles && this.destroyBundles())
            .catch((e) => log.info(`destroyBundles: ${e && e.message}`)).then(() => process.exit(0));
        return this._btEnding;
    }
}

new BarTweaksApp().start().catch((e) => log.error(`bar_tweaks failed to start: ${e && e.message}`));
