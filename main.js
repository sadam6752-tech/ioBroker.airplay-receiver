'use strict';

/*
 * ioBroker.airplay-receiver: AirPlay 1 speakers whose audio plays on any ioBroker player that takes a URL
 * (ioBroker.assistant satellites, Dune HD, others with a `media.url` state).
 * iPhone → RTSP/RTP (ALAC, AES) → jitter buffer → ffmpeg (FLAC/MP3) → HTTP → the player.
 */

const utils = require('@iobroker/adapter-core');
const { RaopReceiver } = require('./lib/receiver');
const { Channel, StreamServer } = require('./lib/streamer');
const { Announcer, ErrorDigest } = require('./lib/mdns');
const { macFor } = require('./lib/raop-crypto');
const { NAMES } = require('./lib/names');
const { helpAnswer } = require('./lib/help');
const { AirplayDeviceManagement } = require('./lib/device-management');
const { AirPlayOutput, DeviceBrowser } = require('./lib/airplay-output');
const { usedTcpPorts, bindOf } = require('./lib/resources');
const {
    normalizeReceivers,
    migrateRows,
    playersFromIds,
    urlStateChoices,
    customIds,
    satelliteDeviceOf,
    groupPlayers,
    addRows,
    presetFor,
    normalizeOutputs,
    normalizeGroups,
    addOutputRows,
    volumeLevel,
    scaleVolume,
    displayTitle,
    fitTitle,
    streamHost,
} = require('./lib/config');

/**
 * @typedef {import('./lib/types').ReceiverConfig} ReceiverConfig
 */

/**
 * @typedef {object} Running
 * @property {ReceiverConfig} cfg - Settings
 * @property {RaopReceiver} raop - AirPlay side
 * @property {Channel} channel - HTTP side
 * @property {string} local - Local address of the current sender connection
 * @property {boolean} started - The player was told to play
 * @property {string} shownTitle - Text on the display
 * @property {boolean} hasMetadata - The sender named the track in this session
 * @property {unknown} titleTimer - Second write of the title after the player connected
 * @property {{min?: unknown, max?: unknown} | null} volumeCommon - Range of the volume state (read once)
 */

/**
 * @param {unknown} adapter - Adapter
 * @returns {import('./lib/types').UsedResourcesApi | null} Its registry calls, or null without registry
 */
function registryOf(adapter) {
    const api = /** @type {import('./lib/types').UsedResourcesApi} */ (adapter);
    try {
        return api.supportsFeature?.('CONTROLLER_USED_RESOURCES') ? api : null;
    } catch {
        return null;
    }
}

class AirplayReceiver extends utils.Adapter {
    /**
     * @param {Partial<utils.AdapterOptions>} [options] - Adapter options
     */
    constructor(options = {}) {
        super({ ...options, name: 'airplay-receiver' });
        /** @type {Running[]} */
        this.running = [];
        /** @type {StreamServer | null} */
        this.http = null;
        /** @type {Announcer | null} */
        this.announcer = null;
        /** @type {ErrorDigest | null} one warning per network outage instead of one per mDNS packet */
        this.mdnsErrors = null;
        this.httpPort = 0;
        /**
         * AirPlay outputs and output groups by id; `members` = ids of the outputs of a group, null for one speaker. An
         * output has no stream of its own (`out` null): it plays in one of `streams`.
         *
         * @type {Map<string, {cfg: import('./lib/config').OutputConfig, out: AirPlayOutput | null, members: string[] | null}>}
         */
        this.outputs = new Map();
        /**
         * What the outputs play: one stream per URL; an output that gets a URL another one plays joins its stream and
         * plays in sync with it.
         *
         * @type {Array<{out: AirPlayOutput, url: string, ids: Set<string>}>}
         */
        this.streams = [];
        this.ffmpegPath = '';
        /** @type {Map<string, number>} volume state of every output, 0 … 100 (its share in a group) */
        this.outputVolumes = new Map();
        /** @type {DeviceBrowser | null} the AirPlay speakers of the network (for the outputs) */
        this.browser = null;
        /** @type {unknown} */
        this.foundTimer = null;
        /** @type {Set<string>} states of players that do not exist, warned once until they are back */
        this.missingIds = new Set();
        // the speakers in the tab Devices (dm:* messages)
        this.deviceManagement = new AirplayDeviceManagement(this);
        this.on('ready', this.onReady.bind(this));
        this.on('message', this.onMessage.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    /**
     * Used resources registry of js-controller 8 (doc/used-resources.md); the calls are missing in older
     * controllers and in the typings of 7.
     *
     * @returns {import('./lib/types').UsedResourcesApi | null} The registry calls, or null without registry
     */
    get registry() {
        return registryOf(this);
    }

    /**
     * Warns before listening when another running instance declares the TCP port.
     *
     * @param {number} port - Port
     * @param {string} bind - Listen address, empty = every address
     * @param {string} what - What the port is for (log)
     */
    async checkPort(port, bind, what) {
        const reg = this.registry;
        if (!reg || !(port > 0)) {
            return;
        }
        const b = bindOf(bind || '');
        try {
            const held = await reg.checkUsedResource('tcpPort', b ? { port, bind: b } : { port });
            if (held.length) {
                this.log.warn(`${what}: TCP port ${port} is already used by ${held.map(h => h.instance).join(', ')}`);
            }
        } catch (e) {
            this.log.debug(`Used resources: check of port ${port} failed: ${e.message}`);
        }
    }

    /**
     * Registers the TCP ports fixed by the configuration once they are open.
     *
     * @param {ReceiverConfig[]} receivers - Running receivers
     */
    async registerPorts(receivers) {
        const reg = this.registry;
        if (!reg) {
            return;
        }
        for (const data of usedTcpPorts(this.httpPort, String(this.config.bind || ''), receivers)) {
            try {
                await reg.registerUsedResource('tcpPort', data);
            } catch (e) {
                this.log.debug(`Used resources: port ${data.port} not registered: ${e.message}`);
            }
        }
    }

    /** @returns {string} Instance of ioBroker.assistant */
    get assistant() {
        return String(this.config.assistantInstance || 'assistant.0').trim() || 'assistant.0';
    }

    /** @returns {import('./lib/types').Timers} Adapter timers */
    get timers() {
        return {
            setTimeout: (cb, ms) => this.setTimeout(cb, ms),
            clearTimeout: h => h && this.clearTimeout(/** @type {ioBroker.Timeout} */ (h)),
            setInterval: (cb, ms) => this.setInterval(cb, ms),
            clearInterval: h => h && this.clearInterval(/** @type {ioBroker.Interval} */ (h)),
        };
    }

    async onReady() {
        await this.setState('info.connection', { val: false, ack: true });
        await this.migrateConfig();
        const ffmpegPath = String(this.config.ffmpegPath || '').trim() || String(require('ffmpeg-static') || '');
        if (!ffmpegPath) {
            this.log.error('No ffmpeg binary for this platform; set the path of an installed ffmpeg in the settings');
            return;
        }

        await this.startOutputs(ffmpegPath);

        let { receivers, problems } = normalizeReceivers(this.config.receivers, this.assistant);
        for (const p of problems) {
            this.log.warn(`Receiver skipped: ${p}`);
        }
        if (!receivers.length && this.config.autoDiscover !== false) {
            receivers = await this.discover();
            for (const r of receivers) {
                r.discovered = true;
            }
            if (receivers.length) {
                this.log.info(`No receiver configured, found: ${receivers.map(r => r.name).join(', ')}`);
            }
        }
        if (!receivers.length) {
            if (!this.outputs.size) {
                this.log.warn('No receiver: add a row with the state that plays a URL in the settings');
            }
            await this.setState('info.connection', { val: this.outputs.size > 0, ack: true });
            return;
        }

        await this.createObjects(receivers);

        const http = new StreamServer(this.log);
        this.http = http;
        await this.checkPort(Number(this.config.port) || 8095, String(this.config.bind || ''), 'HTTP');
        if (this.http !== http) {
            return; // stopped while it was starting
        }
        try {
            this.httpPort = await http.listen(Number(this.config.port) || 8095, String(this.config.bind || '0.0.0.0'));
        } catch (e) {
            this.log.error(`Cannot open the HTTP port ${this.config.port}: ${e.message}`);
            return;
        }
        const mdnsErrors = new ErrorDigest({
            warn: text => this.log.warn(text),
            info: text => this.log.info(text),
            setTimeout: (fn, ms) => this.timers.setTimeout(fn, ms),
            clearTimeout: timer => this.timers.clearTimeout(timer),
        });
        this.mdnsErrors = mdnsErrors;
        this.announcer = new Announcer(e => mdnsErrors.report(`mDNS: ${e.message}`));

        for (const cfg of receivers) {
            if (this.http !== http) {
                return; // stopped while it was starting
            }
            try {
                await this.startReceiver(cfg, ffmpegPath);
            } catch (e) {
                this.log.error(`${cfg.name}: cannot start: ${e.message}`);
            }
        }
        await this.registerPorts(this.running.filter(r => r.raop.port).map(r => r.cfg));
        await this.setState('info.connection', { val: this.running.length > 0 || this.outputs.size > 0, ack: true });
    }

    /**
     * AirPlay outputs: a URL written to `outputs.<id>.url` plays on that AirPlay speaker of the network.
     *
     * @param {string} ffmpegPath - ffmpeg binary
     */
    async startOutputs(ffmpegPath) {
        // the speakers of the network, for the outputs and for "Find AirPlay speakers" in the tab Devices
        this.browser = new DeviceBrowser(e => this.log.debug(`mDNS (outputs): ${e.message}`));
        const { outputs, problems } = normalizeOutputs(this.config.outputs);
        const { groups, problems: groupProblems } = normalizeGroups(this.config.groups, outputs);
        for (const p of [...problems, ...groupProblems]) {
            this.log.warn(`AirPlay output skipped: ${p}`);
        }
        const nameOf = (/** @type {string} */ id) => outputs.find(o => o.id === id)?.name || id;
        /** @type {import('./lib/config').OutputConfig[]} */
        const groupCfgs = groups.map(g => ({ id: g.id, name: g.name, device: g.members.map(nameOf).join(' + ') }));
        await this.createOutputObjects([...outputs, ...groupCfgs]);
        this.ffmpegPath = ffmpegPath;
        for (const cfg of outputs) {
            // it plays in a stream of `streams` once it gets a URL
            this.outputs.set(cfg.id, { cfg, out: null, members: null });
        }
        groups.forEach((g, i) => {
            const members = g.members.map(
                id => /** @type {import('./lib/config').OutputConfig} */ (outputs.find(o => o.id === id)),
            );
            const out = new AirPlayOutput({
                name: g.name,
                ffmpegPath,
                log: this.log,
                timers: this.timers,
                // every speaker of the group gets the same frames with the same RTP time: they play in sync
                // its own volume is its share of the group volume
                members: () => members.map(c => this.memberOf(c)),
            });
            this.wireOutput(groupCfgs[i], out, g.members);
        });
        if (outputs.length) {
            await this.subscribeStatesAsync('outputs.*');
            this.log.info(`AirPlay outputs: ${outputs.map(o => `${o.name} → ${o.device}`).join(', ')}`);
            if (groups.length) {
                this.log.info(`AirPlay groups: ${groupCfgs.map(g => `${g.name} = ${g.device}`).join(', ')}`);
            }
            this.foundTimer = this.setInterval(() => void this.updateFound(), 15_000);
            this.setTimeout(() => void this.updateFound(), 5_000);
        }
    }

    /**
     * Keeps the states of an output or group in step with it.
     *
     * @param {import('./lib/config').OutputConfig} cfg - Output (for a group: its name and members as device)
     * @param {AirPlayOutput} out - Output
     * @param {string[] | null} members - Ids of the outputs of a group, null for one speaker
     */
    wireOutput(cfg, out, members) {
        out.on('playing', playing => {
            void this.setState(`outputs.${cfg.id}.playing`, { val: playing, ack: true });
            // the url state shows what plays: the URL while it plays, empty once it stopped
            void this.setState(`outputs.${cfg.id}.url`, { val: playing ? out.url : '', ack: true });
            this.log.info(`${cfg.name}: ${playing ? `playing ${out.url}` : 'stopped'}`);
        });
        out.on('error', msg => this.log.warn(`${cfg.name}: ${msg}`));
        this.outputs.set(cfg.id, { cfg, out, members });
    }

    /**
     * @param {import('./lib/config').OutputConfig} cfg - Output
     * @returns {import('./lib/airplay-output').Member} Its speaker for a stream: address now, delay, volume as share
     */
    memberOf(cfg) {
        const d = this.browser?.find(cfg.device);
        return {
            name: cfg.name,
            device: d ? { name: cfg.name, host: d.host, port: d.port, txt: d.txt } : null,
            delayMs: cfg.delayMs || 0,
            gain: (this.outputVolumes.get(cfg.id) ?? 50) / 100,
        };
    }

    /**
     * @param {string} id - Output
     * @returns {{out: AirPlayOutput, url: string, ids: Set<string>} | undefined} The stream it plays in
     */
    streamOf(id) {
        return this.streams.find(s => s.ids.has(id));
    }

    /**
     * @param {string} id - Output
     * @param {boolean} playing - It plays
     * @param {string} url - What
     */
    showOutput(id, playing, url) {
        void this.setState(`outputs.${id}.playing`, { val: playing, ack: true });
        void this.setState(`outputs.${id}.url`, { val: playing ? url : '', ack: true });
    }

    /**
     * An output plays a URL. When another output plays the same URL, it joins that stream: the same frames with the
     * same RTP time, in sync (unless "same URL in sync" is switched off); otherwise it gets a stream of its own.
     *
     * @param {string} id - Output
     * @param {string} url - URL
     */
    async playOutput(id, url) {
        const cfg = /** @type {import('./lib/config').OutputConfig} */ (this.outputs.get(id)?.cfg);
        const current = this.streamOf(id);
        if (current?.url === url && current.out.active) {
            // its speaker dropped out and waits for the next try (10 or 30 s): the same URL again connects it now
            if (!current.out.senders.has(cfg.name)) {
                await current.out.addMember(this.memberOf(cfg));
            }
            this.showOutput(id, current.out.playing, url);
            return;
        }
        // the stream is chosen before the first await: outputs that get the same URL at almost the same moment
        // (webradio writes several players at once) end up in one stream
        current?.ids.delete(id);
        const host =
            this.config.joinSameUrl !== false ? this.streams.find(s => s.url === url && s.ids.size) : undefined;
        const stream = host || this.newStream(cfg, url);
        stream.ids.add(id);
        if (current) {
            await this.detach(current, id);
        }
        await this.freeSpeakers(id);
        if (host) {
            try {
                await host.out.addMember(this.memberOf(cfg));
            } catch (e) {
                host.ids.delete(id);
                throw e;
            }
            const others = [...host.ids].filter(x => x !== id).map(x => this.outputs.get(x)?.cfg.name || x);
            this.log.info(`${cfg.name}: playing ${url} in sync with ${others.join(', ') || '-'}`);
            if (host.out.playing && host.ids.has(id)) {
                this.showOutput(id, true, url);
            }
            return;
        }
        try {
            // the volume of a speaker is its own: the stream volume stays 100 %
            await stream.out.play(url, 100);
        } catch (e) {
            this.streams = this.streams.filter(s => s !== stream);
            for (const x of stream.ids) {
                if (x !== id) {
                    this.showOutput(x, false, '');
                }
            }
            throw e;
        }
    }

    /**
     * @param {import('./lib/config').OutputConfig} cfg - Output that starts it
     * @param {string} url - URL
     * @returns {{out: AirPlayOutput, url: string, ids: Set<string>}} A new stream (in `streams`, no output yet)
     */
    newStream(cfg, url) {
        /** @type {{out: AirPlayOutput, url: string, ids: Set<string>}} */
        const stream = {
            url,
            ids: new Set(),
            out: new AirPlayOutput({
                name: cfg.name,
                ffmpegPath: this.ffmpegPath,
                log: this.log,
                timers: this.timers,
                // every output of this stream: the frames go to all with the same RTP time
                members: () =>
                    [...stream.ids].map(x =>
                        this.memberOf(/** @type {import('./lib/config').OutputConfig} */ (this.outputs.get(x)?.cfg)),
                    ),
            }),
        };
        this.streams.push(stream);
        stream.out.on('playing', playing => {
            for (const x of stream.ids) {
                this.showOutput(x, playing, url);
            }
            const names = [...stream.ids].map(x => this.outputs.get(x)?.cfg.name || x).join(', ');
            if (names) {
                this.log.info(`${names}: ${playing ? `playing ${url}` : 'stopped'}`);
            }
            if (!playing) {
                this.streams = this.streams.filter(s => s !== stream);
            }
        });
        stream.out.on('error', msg => this.log.warn(`${cfg.name}: ${msg}`));
        return stream;
    }

    /**
     * An output stops: it leaves its stream; the others in it play on, an empty stream ends.
     *
     * @param {string} id - Output
     */
    async leaveStream(id) {
        const stream = this.streamOf(id);
        stream?.ids.delete(id);
        if (stream) {
            await this.detach(stream, id);
        }
        this.showOutput(id, false, '');
    }

    /**
     * @param {{out: AirPlayOutput, url: string, ids: Set<string>}} stream - Stream the output was taken out of
     * @param {string} id - Output
     */
    async detach(stream, id) {
        if (!stream.ids.size) {
            this.streams = this.streams.filter(s => s !== stream);
            await stream.out.stop();
        } else {
            await stream.out.dropMember(this.outputs.get(id)?.cfg.name || id);
        }
    }

    /**
     * A speaker plays one thing at a time: before an output or group plays, the outputs and groups that share a
     * speaker with it stop (a single output) or play on without that speaker (a group).
     *
     * @param {string} id - Output or group that starts
     */
    async freeSpeakers(id) {
        const entry = this.outputs.get(id);
        if (!entry) {
            return;
        }
        const mine = entry.members || [id];
        // outputs of a group that starts leave what they play on their own
        if (entry.members) {
            for (const m of entry.members) {
                if (this.streamOf(m)) {
                    await this.leaveStream(m);
                }
            }
        }
        // groups that use one of these speakers play on without it
        for (const [otherId, other] of this.outputs) {
            if (otherId === id || !other.members || !other.out?.playing) {
                continue;
            }
            for (const s of mine.filter(x => other.members?.includes(x))) {
                await other.out.dropMember(this.outputs.get(s)?.cfg.name || s);
            }
        }
    }

    /** Writes `outputs.<id>.found`: is the speaker in the network. */
    async updateFound() {
        for (const { cfg, members } of this.outputs.values()) {
            // a group: at least one of its speakers
            const found = members
                ? members.some(id => {
                      const c = this.outputs.get(id)?.cfg;
                      return !!c && !!this.browser?.find(c.device);
                  })
                : !!this.browser?.find(cfg.device);
            await this.setState(`outputs.${cfg.id}.found`, { val: found, ack: true }).catch(() => undefined);
        }
    }

    /**
     * @param {import('./lib/config').OutputConfig[]} outputs - Outputs
     */
    async createOutputObjects(outputs) {
        const keep = new Set(outputs.map(o => `${this.namespace}.outputs.${o.id}`));
        if (outputs.length) {
            await this.extendObject('outputs', { type: 'folder', common: { name: NAMES.outputs }, native: {} });
        }
        for (const o of outputs) {
            await this.extendObject(`outputs.${o.id}`, {
                type: 'channel',
                common: { name: o.name, desc: o.device },
                native: {},
            });
            /** @type {Array<[string, ioBroker.StateCommon]>} */
            const outputStates = [
                ['url', { name: NAMES.outUrl, type: 'string', role: 'media.url', read: true, write: true, def: '' }],
                [
                    'volume',
                    {
                        name: NAMES.outVolume,
                        type: 'number',
                        role: 'level.volume',
                        read: true,
                        write: true,
                        min: 0,
                        max: 100,
                        unit: '%',
                        def: 50,
                    },
                ],
                ['stop', { name: NAMES.outStop, type: 'boolean', role: 'button.stop', read: false, write: true }],
                [
                    'playing',
                    {
                        name: NAMES.outPlaying,
                        type: 'boolean',
                        role: 'indicator',
                        read: true,
                        write: false,
                        def: false,
                    },
                ],
                [
                    'found',
                    { name: NAMES.outFound, type: 'boolean', role: 'indicator', read: true, write: false, def: false },
                ],
            ];
            for (const [key, common] of outputStates) {
                await this.extendObject(`outputs.${o.id}.${key}`, { type: 'state', common, native: {} });
            }
            await this.setState(`outputs.${o.id}.url`, { val: '', ack: true });
            await this.setState(`outputs.${o.id}.playing`, { val: false, ack: true });
            const vol = await this.getStateAsync(`outputs.${o.id}.volume`);
            if (!vol) {
                await this.setState(`outputs.${o.id}.volume`, { val: 50, ack: true });
            }
            this.outputVolumes.set(o.id, Number.isFinite(Number(vol?.val)) ? Number(vol?.val) : 50);
        }
        await this.removeStale('outputs', keep);
    }

    /**
     * Commands to the AirPlay outputs: url (play, empty = stop), volume (0 … 100), stop.
     *
     * @param {string} id - State id
     * @param {ioBroker.State | null | undefined} state - State
     */
    async onStateChange(id, state) {
        if (!state || state.ack) {
            return;
        }
        const m = /^outputs\.([^.]+)\.(url|volume|stop)$/.exec(id.slice(this.namespace.length + 1));
        const entry = m && this.outputs.get(m[1]);
        if (!m || !entry) {
            return;
        }
        const { cfg, out } = entry;
        try {
            if (m[2] === 'url') {
                const url = String(state.val ?? '').trim();
                if (!out) {
                    // an output: it joins the stream of the same URL or gets its own (chosen before any await)
                    const job = (url ? this.playOutput(cfg.id, url) : this.leaveStream(cfg.id)).then(
                        () => null,
                        (/** @type {Error} */ e) => e,
                    );
                    await this.setState(id, { val: url, ack: true });
                    const failed = await job;
                    if (failed) {
                        throw failed;
                    }
                    return;
                }
                await this.setState(id, { val: url, ack: true });
                if (!url) {
                    await out.stop();
                    return;
                }
                const v = Number((await this.getStateAsync(`outputs.${cfg.id}.volume`))?.val);
                await this.freeSpeakers(cfg.id);
                await out.play(url, Number.isFinite(v) ? v : 50);
            } else if (m[2] === 'volume') {
                const v = Math.round(Math.max(0, Math.min(100, Number(state.val) || 0)));
                await this.setState(id, { val: v, ack: true });
                if (out) {
                    await out.setVolume(v); // a group: all its speakers
                    return;
                }
                this.outputVolumes.set(cfg.id, v);
                // an output: its speaker in its stream, and its share in a group that plays
                await this.streamOf(cfg.id)?.out.setGain(cfg.name, v / 100);
                for (const other of this.outputs.values()) {
                    if (other.members?.includes(cfg.id) && other.out?.playing) {
                        await other.out.setGain(cfg.name, v / 100);
                    }
                }
            } else {
                await (out ? out.stop() : this.leaveStream(cfg.id));
                await this.setState(id, { val: false, ack: true });
            }
        } catch (e) {
            this.log.warn(`${cfg.name}: ${e.message}`);
            await this.setState(`outputs.${cfg.id}.url`, { val: '', ack: true });
        }
    }

    /**
     * @returns {Array<{cfg: import('./lib/config').OutputConfig, host: string, port: number, found: boolean,
     *   playing: boolean, model: string}>} The AirPlay outputs for the tab Devices
     */
    outputInfo() {
        return [...this.outputs.values()].map(({ cfg, out, members }) => {
            if (members) {
                const found = members.some(id => {
                    const c = this.outputs.get(id)?.cfg;
                    return !!c && !!this.browser?.find(c.device);
                });
                return { cfg, host: '', port: 0, found, playing: !!out?.playing, model: '', group: true };
            }
            const d = this.browser?.find(cfg.device);
            return {
                cfg,
                host: d?.host || '',
                port: d?.port || 0,
                found: !!d,
                playing: !!this.streamOf(cfg.id)?.out.playing,
                model: d?.model || '',
                group: false,
            };
        });
    }

    /** @returns {Array<{instance: string, name: string, host: string, model: string}>} Speakers without an output */
    freeOutputDevices() {
        const rows = Array.isArray(this.config.outputs) ? this.config.outputs : [];
        const have = new Set(
            rows.map(r =>
                String(r?.device || '')
                    .trim()
                    .toLowerCase(),
            ),
        );
        return (this.browser?.list() || [])
            .filter(d => !have.has(d.instance.toLowerCase()) && !have.has(d.name.toLowerCase()))
            .map(d => ({ instance: d.instance, name: d.name, host: d.host, model: d.model }));
    }

    /**
     * @param {string[]} instances - mDNS instance names of speakers to add
     * @returns {{rows: Array<Record<string, unknown>>, added: string[]}} The new output table and the added names
     */
    planOutputs(instances) {
        const rows = Array.isArray(this.config.outputs) ? this.config.outputs : [];
        const devices = instances.map(i => {
            const d = this.browser?.find(i);
            return { instance: i, name: d?.name || i.slice(i.indexOf('@') + 1) };
        });
        return addOutputRows(rows, devices);
    }

    /**
     * Writes the output table into the settings of the instance; js-controller restarts the instance.
     *
     * @param {Array<Record<string, unknown>>} rows - All rows
     */
    async writeOutputs(rows) {
        const id = `system.adapter.${this.namespace}`;
        const obj = await this.getForeignObjectAsync(id);
        if (!obj) {
            throw new Error(`${id} not found`);
        }
        obj.native.outputs = rows;
        this.log.info(`AirPlay outputs changed in the tab Devices (${rows.length} rows); the instance restarts`);
        await this.setForeignObjectAsync(id, obj);
    }

    /**
     * Rows of version 0.0.x name a satellite player; they are written once in the new form (play URL state). This run
     * goes on with the new rows; js-controller may restart the instance because its object changed.
     */
    async migrateConfig() {
        const rows = migrateRows(this.config.receivers, this.assistant);
        if (!rows) {
            return;
        }
        this.config.receivers = rows;
        try {
            // the whole object: extendForeignObject would merge the old row into the new one
            const id = `system.adapter.${this.namespace}`;
            const obj = await this.getForeignObjectAsync(id);
            if (!obj) {
                return;
            }
            obj.native.receivers = rows;
            await this.setForeignObjectAsync(id, obj);
            this.log.info('The receiver table was converted to play URL states (one-time).');
        } catch (e) {
            this.log.warn(`Cannot convert the receiver table: ${e.message}`);
        }
    }

    /**
     * One receiver per media player of ioBroker.assistant, named after its satellite.
     *
     * @returns {Promise<ReceiverConfig[]>} Receivers
     */
    async discover() {
        try {
            const players = playersFromIds(this.assistant, await this.playerStateIds());
            const used = new Set();
            const rows = [];
            for (const p of players) {
                if (used.has(p.satellite)) {
                    continue; // one speaker per satellite
                }
                used.add(p.satellite);
                rows.push({
                    name: p.satellite,
                    urlState: `${this.assistant}.satellites.${p.satellite}.controls.${p.player}.url`,
                });
            }
            return normalizeReceivers(rows, this.assistant).receivers;
        } catch (e) {
            this.log.warn(`Search for satellites failed: ${e.message}`);
            return [];
        }
    }

    /** @returns {Promise<string[]>} Ids of all `url` states of the assistant's players */
    async playerStateIds() {
        const objs = await this.getForeignObjectsAsync(`${this.assistant}.satellites.*.controls.*.url`, 'state');
        return Object.keys(objs || {});
    }

    /**
     * @param {ReceiverConfig[]} receivers - Receivers
     */
    async createObjects(receivers) {
        await this.extendObject('receivers', { type: 'folder', common: { name: NAMES.receivers }, native: {} });
        const states = [
            // indicator.connected belongs to info.connection of an instance only
            ['connected', 'boolean', 'indicator', false],
            ['playing', 'boolean', 'indicator', false],
            ['client', 'string', 'text', ''],
            ['title', 'string', 'media.title', ''],
            ['artist', 'string', 'media.artist', ''],
            ['album', 'string', 'media.album', ''],
            ['volume', 'number', 'value.volume', 0],
            ['streamUrl', 'string', 'text.url', ''],
        ];
        const keep = new Set(receivers.map(r => `${this.namespace}.receivers.${r.id}`));
        for (const r of receivers) {
            await this.extendObject(`receivers.${r.id}`, {
                type: 'channel',
                common: { name: r.name, desc: r.urlState },
                native: {},
            });
            for (const [key, type, role, def] of states) {
                await this.extendObject(`receivers.${r.id}.${key}`, {
                    type: 'state',
                    common: {
                        name: NAMES[/** @type {string} */ (key)],
                        type: /** @type {ioBroker.CommonType} */ (type),
                        role: /** @type {string} */ (role),
                        read: true,
                        write: false,
                        def,
                        ...(key === 'volume' ? { unit: '%', min: 0, max: 100 } : {}),
                    },
                    native: {},
                });
                await this.setState(`receivers.${r.id}.${key}`, { val: def, ack: true });
            }
        }
        await this.removeStale('receivers', keep);
    }

    /**
     * Deletes the channels of speakers or outputs that were removed from the settings.
     *
     * @param {string} folder - receivers or outputs
     * @param {Set<string>} keep - Full ids of the channels that stay
     */
    async removeStale(folder, keep) {
        const channels = await this.getObjectViewAsync('system', 'channel', {
            startkey: `${this.namespace}.${folder}.`,
            endkey: `${this.namespace}.${folder}.香`,
        });
        for (const row of channels?.rows || []) {
            if (keep.has(row.id)) {
                continue;
            }
            // states with History, InfluxDB, SQL … settings are kept, their settings would be lost
            const linked = customIds(await this.getForeignObjectsAsync(`${row.id}.*`));
            if (linked.length) {
                this.log.warn(
                    `${row.id} is no longer configured but kept: ${linked.join(', ')} ${linked.length === 1 ? 'has' : 'have'} custom settings (History, InfluxDB, SQL …); remove them and restart the adapter to delete it`,
                );
                continue;
            }
            await this.delForeignObjectAsync(row.id, { recursive: true });
        }
    }

    /**
     * @param {ReceiverConfig} cfg - Receiver
     * @param {string} ffmpegPath - ffmpeg binary
     */
    async startReceiver(cfg, ffmpegPath) {
        if (cfg.titlePreset && cfg.titleState && !(await this.targetExists(cfg.titleState))) {
            // a satellite without a display (e.g. an Echo Dot) has no media_title: no title, no warning
            this.log.info(
                `${cfg.name}: ${cfg.titleState} does not exist (a satellite without a display?): no title is written; put - in the title state of its row to say so`,
            );
            cfg.titleState = '';
        }
        const mac = macFor(cfg.name);
        const raop = new RaopReceiver({
            name: cfg.name,
            mac,
            port: cfg.rtspPort,
            holdMs: Math.max(50, Number(this.config.holdMs) || 350),
            // a pause keeps the stream open with silence for this long, then the player is stopped
            idleMs: Math.max(2, Number(this.config.idleStop) || 60) * 1000,
            timers: this.timers,
            log: this.log,
        });
        const channel = new Channel({
            id: cfg.id,
            name: cfg.name,
            codec: cfg.codec,
            sampleRate: cfg.sampleRate,
            channels: cfg.channels,
            prerollMs: Math.max(0, Number(this.config.prerollMs ?? 1500)),
            // the player may replace the display text while it starts the new stream: write ours again
            onListener: () => this.refreshTitle(r),
            ffmpegPath,
            log: this.log,
        });
        this.http?.add(channel);
        /** @type {Running} */
        const r = {
            cfg,
            raop,
            channel,
            local: '',
            started: false,
            shownTitle: '',
            hasMetadata: false,
            titleTimer: null,
            volumeCommon: null,
        };
        this.running.push(r);
        const base = `receivers.${cfg.id}`;
        const set = (key, val) =>
            this.setState(`${base}.${key}`, { val, ack: true }).catch(e => this.log.debug(e.message));

        raop.on('session', s => {
            r.local = s.local;
            channel.setFormat(s.format);
            set('connected', true);
            set('client', s.client);
            // the display still shows what played before (a radio station) until the sender names the track
            if (!r.hasMetadata) {
                void this.showTitle(r, fitTitle(`AirPlay – ${s.client}`, cfg.titleBytes));
            }
        });
        raop.on('frame', frame => channel.push(frame));
        raop.on('active', active => {
            if (active) {
                channel.startPreroll();
                void this.play(r);
            } else {
                void this.stopPlaying(r);
            }
            set('playing', active);
        });
        raop.on('volume', db => {
            const level = volumeLevel(db);
            set('volume', Math.round(level * 100));
            if (this.config.syncVolume !== false && cfg.volumeState) {
                void this.setVolume(r, level);
            }
        });
        raop.on('metadata', info => {
            set('title', info.title || '');
            set('artist', info.artist || '');
            set('album', info.album || '');
            const text = displayTitle(info, cfg.titleBytes);
            if (text) {
                r.hasMetadata = true;
                void this.showTitle(r, text);
            }
        });
        raop.on('end', () => {
            r.hasMetadata = false;
            this.timers.clearTimeout(r.titleTimer);
            r.titleTimer = null;
            void this.stopPlaying(r);
            channel.reset();
            for (const [key, val] of [
                ['connected', false],
                ['playing', false],
                ['client', ''],
                ['title', ''],
                ['artist', ''],
                ['album', ''],
            ]) {
                set(key, val);
            }
            void this.showTitle(r, '');
        });

        await this.checkPort(cfg.rtspPort, '', `${cfg.name}: RTSP`);
        const port = await raop.start();
        this.announcer?.publish(mac, cfg.name, port, e =>
            this.mdnsErrors ? this.mdnsErrors.report(`${cfg.name}: mDNS: ${e.message}`) : this.log.warn(e.message),
        );
        set('streamUrl', this.streamUrl(r));
        this.log.info(
            `AirPlay speaker "${cfg.name}" on port ${port} → ${cfg.urlState} ` +
                `(${cfg.codec.toUpperCase()} ${cfg.sampleRate} Hz ${cfg.channels === 2 ? 'stereo' : 'mono'})`,
        );
        for (const id of await this.missingTargets(cfg)) {
            this.warnMissing(id);
        }
    }

    /**
     * The states of the player of a speaker that do not exist (e.g. its satellite was deleted in ioBroker.assistant).
     *
     * @param {ReceiverConfig} cfg - Receiver
     * @returns {Promise<string[]>} Ids of the missing states
     */
    async missingTargets(cfg) {
        const ids = [...new Set([cfg.urlState, cfg.stopState, cfg.volumeState, cfg.titleState].filter(Boolean))];
        const missing = [];
        for (const id of ids) {
            if (!(await this.targetExists(id))) {
                missing.push(id);
            }
        }
        return missing;
    }

    /**
     * @param {string} id - State of a player
     * @returns {Promise<boolean>} Its object exists (an error while reading counts as existing)
     */
    async targetExists(id) {
        try {
            return !!(await this.getForeignObjectAsync(id));
        } catch {
            return true;
        }
    }

    /**
     * One warning per missing state of a player instead of one per write.
     *
     * @param {string} id - State of a player
     */
    warnMissing(id) {
        if (this.missingIds.has(id)) {
            return;
        }
        this.missingIds.add(id);
        this.log.warn(
            `${id} does not exist (deleted or renamed in its adapter?): nothing is written there until it is back; check the speaker table`,
        );
    }

    /** @returns {import('./lib/device-management').SpeakerInfo[]} The running speakers for the tab Devices */
    speakers() {
        return this.running.map(r => ({
            cfg: r.cfg,
            port: r.raop.port || 0,
            client: r.raop.session?.client || '',
            format: r.raop.session?.format || null,
            streamUrl: this.streamUrl(r),
        }));
    }

    /** @returns {boolean} The speakers are announced with mDNS */
    announced() {
        return !!this.announcer && this.running.length > 0;
    }

    /**
     * Ends the AirPlay session of a speaker (tab Devices): the sender is disconnected, the player stopped.
     *
     * @param {string} id - Id of the speaker
     * @returns {string | null} Name of the sender, null when none was connected
     */
    endSession(id) {
        const r = this.running.find(x => x.cfg.id === id);
        const session = r?.raop.session;
        if (!r || !session) {
            return null;
        }
        r.raop.endSession('ended in the admin');
        return session.client || '?';
    }

    /**
     * @param {string} urlState - Play URL state of a player
     * @returns {Promise<boolean>} Its preset names a title state that does not exist (a satellite without a display)
     */
    async noTitleFor(urlState) {
        const title = presetFor(urlState).titleState;
        return !!title && !(await this.targetExists(title));
    }

    /**
     * The name of the device of a player for a new row: the name of the satellite in ioBroker.assistant or
     * ioBroker.satellite-display, else the part of the id before the state.
     *
     * @param {string} urlState - Play URL state
     * @returns {Promise<string>} Name
     */
    async deviceNameOf(urlState) {
        const device = satelliteDeviceOf(urlState);
        if (device) {
            try {
                const name = (await this.getForeignObjectAsync(device))?.common?.name;
                const text = typeof name === 'object' && name ? name.en || Object.values(name)[0] : name;
                if (text && String(text).trim()) {
                    return String(text).trim();
                }
            } catch {
                // the id is enough
            }
            return device.split('.').pop() || urlState;
        }
        return urlState.split('.').slice(-3, -2)[0] || urlState;
    }

    /**
     * The speaker table with players taken over from the tab Devices. While the table is empty the speakers of the
     * automatic search run; they are taken along, because one row ends the search.
     *
     * @param {string[]} urlStates - Play URL states to add
     * @returns {Promise<{rows: Array<Record<string, unknown>>, added: string[]}>} The new table and the added names
     */
    async planRows(urlStates) {
        const rows = Array.isArray(this.config.receivers) ? this.config.receivers : [];
        const adds = [];
        const configured = rows.some(r => r && String(r.urlState || r.player || '').trim());
        const found = configured ? [] : this.running.filter(r => r.cfg.discovered).map(r => r.cfg);
        for (const cfg of found) {
            adds.push({ name: cfg.name, urlState: cfg.urlState, noTitle: await this.noTitleFor(cfg.urlState) });
        }
        for (const urlState of urlStates) {
            adds.push({
                name: await this.deviceNameOf(urlState),
                urlState,
                noTitle: await this.noTitleFor(urlState),
            });
        }
        return addRows(rows, adds);
    }

    /**
     * Writes the speaker table into the settings of the instance; js-controller restarts the instance.
     *
     * @param {Array<Record<string, unknown>>} rows - All rows
     */
    async writeRows(rows) {
        const id = `system.adapter.${this.namespace}`;
        const obj = await this.getForeignObjectAsync(id);
        if (!obj) {
            throw new Error(`${id} not found`);
        }
        obj.native.receivers = rows;
        this.log.info(`Speaker table changed in the tab Devices (${rows.length} rows); the instance restarts`);
        await this.setForeignObjectAsync(id, obj);
    }

    /**
     * The players of ioBroker.assistant and ioBroker.satellite-display that no speaker uses (tab Devices, "Find
     * players"), one device (same address) together.
     *
     * @returns {Promise<ReturnType<typeof groupPlayers>>} Devices without a speaker, and those a speaker already
     *   plays on through the other adapter
     */
    async playerGroups() {
        const rows = Array.isArray(this.config.receivers) ? this.config.receivers : [];
        const usedIds = [
            ...new Set(
                [
                    ...this.running.map(r => r.cfg.urlState),
                    ...rows.map(row => String(row?.urlState || '').trim()),
                ].filter(Boolean),
            ),
        ];
        /** @type {Map<string, string>} address of a satellite device (native.esphome / native.host) */
        const hosts = new Map();
        const hostOf = async (/** @type {string} */ id) => {
            const device = satelliteDeviceOf(id);
            if (!device) {
                return '';
            }
            if (!hosts.has(device)) {
                let host = '';
                try {
                    const native = (await this.getForeignObjectAsync(device))?.native || {};
                    host = String(native.esphome || native.host || '').trim();
                } catch {
                    host = '';
                }
                hosts.set(device, host);
            }
            return hosts.get(device) || '';
        };
        const ids = [];
        for (const pattern of [
            'assistant.*.satellites.*.controls.*.url',
            'satellite-display.*.satellites.*.media.url',
        ]) {
            try {
                ids.push(...Object.keys((await this.getForeignObjectsAsync(pattern, 'state')) || {}));
            } catch (e) {
                this.log.debug(`Search for players (${pattern}) failed: ${e.message}`);
            }
        }
        const players = [];
        for (const id of new Set(ids)) {
            players.push({ id, host: await hostOf(id) });
        }
        const used = [];
        for (const id of usedIds) {
            used.push({ id, host: await hostOf(id) });
        }
        return groupPlayers(players, used);
    }

    /**
     * @param {Running} r - Receiver
     * @returns {string} URL the player fetches
     */
    streamUrl(r) {
        return `http://${streamHost(this.config.urlHost, r.local)}:${this.httpPort}${r.channel.path}`;
    }

    /**
     * Tells the player to fetch the stream.
     *
     * @param {Running} r - Receiver
     */
    async play(r) {
        const url = this.streamUrl(r);
        r.started = true;
        await this.setState(`receivers.${r.cfg.id}.streamUrl`, { val: url, ack: true });
        this.log.info(`${r.cfg.name}: playing on ${r.cfg.urlState} (${url})`);
        await this.writeTarget(r.cfg.urlState, url);
        if (r.shownTitle) {
            await this.writeTarget(r.cfg.titleState, r.shownTitle, true);
        }
    }

    /**
     * The player opened the stream: while it starts playing it may still show (or set) the text of what played
     * before, so the current title is written now and once more two seconds later.
     *
     * @param {Running} r - Receiver
     */
    refreshTitle(r) {
        if (!r.shownTitle || !r.cfg.titleState) {
            return;
        }
        void this.writeTarget(r.cfg.titleState, r.shownTitle, true);
        this.timers.clearTimeout(r.titleTimer);
        r.titleTimer = this.timers.setTimeout(() => {
            r.titleTimer = null;
            if (r.shownTitle) {
                void this.writeTarget(r.cfg.titleState, r.shownTitle, true);
            }
        }, 2000);
    }

    /**
     * Stops the player, if this adapter started it.
     *
     * @param {Running} r - Receiver
     */
    async stopPlaying(r) {
        r.channel.disconnect();
        if (!r.started) {
            return;
        }
        r.started = false;
        this.log.info(`${r.cfg.name}: stopped`);
        await this.writeTarget(r.cfg.stopState, r.cfg.stopValue);
    }

    /**
     * @param {Running} r - Receiver
     * @param {string} text - Display text
     */
    async showTitle(r, text) {
        r.shownTitle = text;
        await this.writeTarget(r.cfg.titleState, text, true);
    }

    /**
     * The AirPlay volume on the player's own scale (its `min` … `max`).
     *
     * @param {Running} r - Receiver
     * @param {number} level - 0 … 1
     */
    async setVolume(r, level) {
        if (!r.volumeCommon) {
            try {
                const obj = await this.getForeignObjectAsync(r.cfg.volumeState);
                r.volumeCommon = /** @type {{min?: unknown, max?: unknown}} */ (obj?.common || {});
            } catch {
                r.volumeCommon = {};
            }
        }
        await this.writeTarget(r.cfg.volumeState, scaleVolume(level, r.volumeCommon));
    }

    /**
     * Writes a state of the player (a command, ack false).
     *
     * @param {string} id - State id; empty = nothing to do
     * @param {ioBroker.StateValue} val - Value
     * @param {boolean} [optional] - Skip silently when the state does not exist
     */
    async writeTarget(id, val, optional = false) {
        if (!id) {
            return;
        }
        try {
            if (!(await this.targetExists(id))) {
                if (!optional) {
                    this.warnMissing(id);
                }
                return;
            }
            if (this.missingIds.delete(id)) {
                this.log.info(`${id} exists again`);
            }
            await this.setForeignStateAsync(id, { val, ack: false });
        } catch (e) {
            this.log.warn(`Cannot write ${id}: ${e.message}`);
        }
    }

    /**
     * @param {ioBroker.Message} obj - Message
     */
    async onMessage(obj) {
        if (!obj?.command || obj.command.startsWith('dm:')) {
            return; // dm:* is answered by lib/device-management.js
        }
        const answer = result => obj.callback && this.sendTo(obj.from, obj.command, result, obj.callback);
        try {
            if (obj.command === 'help') {
                // what the adapter is and which states an AI agent reads (lib/help.js)
                answer(helpAnswer());
            } else if (obj.command === 'listOutputs') {
                // the outputs of the table, for the member list of a group
                const rows = Array.isArray(this.config.outputs) ? this.config.outputs : [];
                answer(
                    rows
                        .map(r => String(r?.name || r?.device || '').trim())
                        .filter(Boolean)
                        .map(n => ({ label: n, value: n })),
                );
            } else if (obj.command === 'listOutputDevices') {
                // the AirPlay speakers of the network, for the output table
                answer((this.browser?.list() || []).map(d => ({ label: `${d.name} (${d.host})`, value: d.instance })));
            } else if (obj.command === 'listUrlStates') {
                // every writable state with role media.url: assistant players, Dune HD, others
                const objs = await this.getForeignObjectsAsync('*', 'state');
                answer(urlStateChoices(objs, this.namespace));
            } else {
                answer({ error: `Unknown command ${obj.command}` });
            }
        } catch (e) {
            answer({ error: e.message });
        }
    }

    /**
     * @param {() => void} callback - Done
     */
    async onUnload(callback) {
        try {
            for (const r of this.running) {
                this.timers.clearTimeout(r.titleTimer);
                await this.stopPlaying(r);
                await r.raop.stop();
            }
            this.running = [];
            this.clearInterval(/** @type {ioBroker.Interval} */ (this.foundTimer));
            this.foundTimer = null;
            for (const { out } of this.outputs.values()) {
                await out?.stop();
            }
            for (const stream of this.streams) {
                await stream.out.stop();
            }
            this.streams = [];
            this.outputs.clear();
            this.browser?.close();
            this.browser = null;
            this.mdnsErrors?.stop();
            this.mdnsErrors = null;
            await this.announcer?.close();
            this.announcer = null;
            await this.http?.close();
            this.http = null;
            await this.setState('info.connection', { val: false, ack: true });
        } catch (e) {
            this.log.error(`Unload: ${e.message}`);
        } finally {
            callback();
        }
    }
}

if (require.main !== module) {
    /**
     * @param {Partial<utils.AdapterOptions>} [options] - Adapter options
     */
    module.exports = options => new AirplayReceiver(options);
} else {
    new AirplayReceiver();
}
