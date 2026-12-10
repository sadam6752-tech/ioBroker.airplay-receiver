'use strict';

/*
 * AirPlay outputs: the opposite direction of the receivers. A URL written to `outputs.<name>.url` plays on an AirPlay
 * speaker of the network: ffmpeg fetches the stream and decodes it to PCM (44.1 kHz, 16 bit, stereo), every 352
 * samples (8 ms) one ALAC frame goes out over RTP (lib/raop-sender.js). The speakers are found with mDNS
 * (`_raop._tcp`); the receivers of this adapter (and of other ioBroker hosts with it) are left out, or a stream would
 * play into itself.
 */

const { spawn } = require('node:child_process');
const http = require('node:http');
const https = require('node:https');
const { EventEmitter } = require('node:events');
const crypto = require('node:crypto');
const { Bonjour } = require('bonjour-service');
const { RaopSender, alacFrame, FRAME_LENGTH, SAMPLE_RATE } = require('./raop-sender');

/**
 * @typedef {import('./types').Timers} Timers
 * @typedef {import('./types').Logger} Logger
 * @typedef {import('./raop-sender').DeviceInfo} DeviceInfo
 */

/** What the receivers of this adapter announce as model (lib/mdns.js) */
const OWN_MODEL = 'ioBrokerAirPlayReceiver';
const BYTES_PER_FRAME = FRAME_LENGTH * 4;
const BYTES_PER_SECOND = SAMPLE_RATE * 4;
/** Audio that must be there before the first sound (and again after the source ran dry) */
const PREFILL = Math.round(BYTES_PER_SECOND * 0.3);
/** ffmpeg is paused above this much buffered audio (a file is decoded faster than real time) */
const HIGH_WATER = BYTES_PER_SECOND * 3;
const LOW_WATER = BYTES_PER_SECOND * 1.5;
const PACKET_SECONDS = FRAME_LENGTH / SAMPLE_RATE;

/**
 * @typedef {object} FoundDevice
 * @property {string} instance - mDNS instance name, e.g. `001122334455@Onkyo TX-NR555`
 * @property {string} name - The name after `MAC@`
 * @property {string} host - IPv4 address
 * @property {number} port - RTSP port
 * @property {Record<string, string>} txt - TXT record
 * @property {string} model - `am` of the TXT record
 */

/**
 * @param {string} instance - mDNS instance name
 * @returns {string} The name after the `MAC@` prefix
 */
function displayName(instance) {
    const at = String(instance).indexOf('@');
    return at >= 0 ? String(instance).slice(at + 1) : String(instance);
}

/**
 * A `_raop._tcp` service as a device, null for one of our own receivers or one without an IPv4 address.
 *
 * @param {{name?: string, port?: number, addresses?: string[], referer?: {address?: string}, txt?: unknown}} s - Service
 *   of bonjour-service
 * @returns {FoundDevice | null} Device
 */
function deviceOf(s) {
    /** @type {Record<string, string>} */
    const txt = {};
    for (const [k, v] of Object.entries(s.txt && typeof s.txt === 'object' ? s.txt : {})) {
        txt[String(k).toLowerCase()] = Buffer.isBuffer(v) ? v.toString() : String(v);
    }
    if (txt.am === OWN_MODEL) {
        return null;
    }
    const v4 = (/** @type {string | undefined} */ a) => !!a && /^\d+\.\d+\.\d+\.\d+$/.test(a);
    const host = (s.addresses || []).find(v4) || (v4(s.referer?.address) ? s.referer?.address : '');
    if (!s.name || !host || !s.port) {
        return null;
    }
    return { instance: s.name, name: displayName(s.name), host, port: s.port, txt, model: txt.am || '' };
}

/** The AirPlay speakers of the network (`_raop._tcp`), kept up to date. */
class DeviceBrowser {
    /**
     * @param {(e: Error) => void} onError - mDNS error (no network …)
     */
    constructor(onError) {
        this.bonjour = new Bonjour({}, onError);
        /** @type {Map<string, FoundDevice>} */
        this.devices = new Map();
        this.browser = this.bonjour.find({ type: 'raop' });
        this.browser.on('up', s => this.add(s));
        this.browser.on('srv-update', s => this.add(s));
        this.browser.on('txt-update', s => this.add(s));
        this.browser.on('down', s => s?.name && this.devices.delete(s.name));
    }

    /** @param {import('bonjour-service').Service} s - Service */
    add(s) {
        const d = deviceOf(s);
        if (d) {
            this.devices.set(d.instance, d);
        }
    }

    /** Asks the network again (e.g. before a list is shown). */
    refresh() {
        try {
            this.browser.update();
        } catch {
            // closed
        }
    }

    /** @returns {FoundDevice[]} Found devices, sorted by name */
    list() {
        return [...this.devices.values()].sort((a, b) => a.name.localeCompare(b.name));
    }

    /**
     * @param {string} device - Instance name, or the name after `MAC@`
     * @returns {FoundDevice | undefined} The device
     */
    find(device) {
        const d = String(device || '').trim();
        return (
            this.devices.get(d) ||
            [...this.devices.values()].find(x => x.name.toLowerCase() === d.toLowerCase()) ||
            [...this.devices.values()].find(x => x.instance.toLowerCase() === d.toLowerCase())
        );
    }

    /** Stops browsing. */
    close() {
        try {
            this.browser.stop();
            this.bonjour.destroy();
        } catch {
            // closed
        }
    }
}

/**
 * @param {string} url - Stream URL
 * @returns {boolean} The adapter fetches it itself (http, https) and hands it to ffmpeg through a pipe
 */
function fetchedByUs(url) {
    return /^https?:\/\//i.test(url);
}

/**
 * Arguments of ffmpeg: the input as PCM s16le 44.1 kHz stereo on stdout. A web stream comes through stdin: the static
 * ffmpeg builds crash (SIGSEGV) on some Linux hosts as soon as they resolve a host name themselves.
 *
 * @param {string} url - Stream URL or file
 * @returns {string[]} Arguments
 */
function ffmpegArgs(url) {
    return [
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        fetchedByUs(url) ? 'pipe:0' : url,
        '-vn',
        '-f',
        's16le',
        '-ar',
        String(SAMPLE_RATE),
        '-ac',
        '2',
        'pipe:1',
    ];
}

/**
 * A web stream fetched by the adapter (DNS, TLS, redirects) and written into a stream (stdin of ffmpeg). A live
 * stream (no Content-Length) that breaks off is fetched again, up to five times in a row.
 */
class HttpSource {
    /**
     * @param {string} url - http(s) URL
     * @param {NodeJS.WritableStream} sink - Where the bytes go (ffmpeg stdin)
     * @param {object} o - Options
     * @param {Timers} o.timers - Adapter timers
     * @param {Logger} o.log - Logger
     * @param {string} o.name - Name for the log
     * @param {(message: string) => void} o.onFail - The stream could not be fetched (nothing more comes)
     */
    constructor(url, sink, o) {
        this.url = url;
        this.sink = sink;
        this.o = o;
        /** @type {http.ClientRequest | null} */
        this.req = null;
        this.stopped = false;
        this.retries = 0;
        /** @type {unknown} */
        this.retryTimer = null;
    }

    /** Starts fetching. */
    start() {
        this.request(this.url, 0);
    }

    /**
     * @param {string} url - URL
     * @param {number} redirects - Redirects so far
     */
    request(url, redirects) {
        if (this.stopped) {
            return;
        }
        const lib = /^https:/i.test(url) ? https : http;
        let got = 0;
        const req = lib.get(
            url,
            { headers: { 'User-Agent': 'ioBroker.airplay-receiver', 'Icy-MetaData': '0', Accept: '*/*' } },
            res => {
                const status = res.statusCode || 0;
                if (status >= 300 && status < 400 && res.headers.location) {
                    res.resume();
                    if (redirects >= 5) {
                        this.fail('too many redirects');
                        return;
                    }
                    this.request(new URL(res.headers.location, url).href, redirects + 1);
                    return;
                }
                if (status !== 200 && status !== 206) {
                    res.resume();
                    this.fail(`HTTP ${status} ${res.statusMessage || ''}`.trim());
                    return;
                }
                const live = !res.headers['content-length'];
                res.on('data', chunk => {
                    got += chunk.length;
                    if (got > 1024 * 1024) {
                        this.retries = 0; // it played a while: a later break starts counting again
                    }
                });
                res.pipe(this.sink, { end: false });
                res.on('end', () => (live ? this.again('the stream ended') : this.finish()));
                res.on('error', e => this.again(e.message));
            },
        );
        this.req = req;
        req.setTimeout(15_000, () => req.destroy(new Error('no answer within 15 s')));
        req.on('error', e => (got ? this.again(e.message) : this.fail(e.message)));
    }

    /** @param {string} why - Why the live stream broke off */
    again(why) {
        if (this.stopped) {
            return;
        }
        if (++this.retries > 5) {
            this.fail(`${why}, gave up after 5 attempts`);
            return;
        }
        this.o.log.debug(`${this.o.name}: ${why}, fetching the stream again`);
        this.retryTimer = this.o.timers.setTimeout(() => this.request(this.url, 0), 2000);
    }

    /** @param {string} message - Why nothing more comes */
    fail(message) {
        if (this.stopped) {
            return;
        }
        this.o.onFail(message);
        this.finish();
    }

    /** The whole file is there: ffmpeg gets the end of its input. */
    finish() {
        if (!this.stopped) {
            this.stopped = true;
            try {
                this.sink.end();
            } catch {
                // ffmpeg is gone
            }
        }
    }

    /** Stops fetching (the output stops). */
    stop() {
        this.stopped = true;
        this.o.timers.clearTimeout(this.retryTimer);
        this.req?.destroy();
        this.req = null;
    }
}

/**
 * @typedef {object} Member - A speaker of an output
 * @property {string} name - Name for the log
 * @property {DeviceInfo | null} device - The speaker now (address, port, TXT), null when not found
 * @property {number} [delayMs] - It plays later by so much (set by the user)
 * @property {number} [gain] - Share of the group volume for this speaker, 0 … 1 (its own volume in a group)
 */

/**
 * One AirPlay output: plays URLs on one speaker, or on several in sync (a group). One ffmpeg, one clock: every frame
 * goes to every speaker with the same RTP time, and the sync packets tie that time to the same NTP clock, so each
 * speaker plays it at the same moment after its own fixed delay.
 *
 * Events: `playing` (boolean) when it starts or stops, `error` (message) when a URL could not be played or every
 * speaker was lost.
 */
class AirPlayOutput extends EventEmitter {
    /**
     * @param {object} o - Options
     * @param {string} o.name - Name for the log
     * @param {string} o.ffmpegPath - ffmpeg binary
     * @param {Logger} o.log - Logger
     * @param {Timers} o.timers - Adapter timers
     * @param {() => DeviceInfo | null} [o.resolve] - One speaker: the speaker now, null when not found
     * @param {() => Member[]} [o.members] - Several speakers (a group); instead of resolve
     * @param {number} [o.delayMs] - One speaker: it plays later by so much
     * @param {typeof spawn} [o.spawn] - For tests
     * @param {typeof RaopSender} [o.Sender] - For tests
     */
    constructor(o) {
        super();
        this.o = o;
        this.generation = 0;
        /** @type {Map<string, RaopSender>} the connected speakers by name */
        this.senders = new Map();
        /** @type {Set<string>} speakers taken out of this play (they play something else now) */
        this.excluded = new Set();
        /** A play is under way or runs (speakers can be added) */
        this.active = false;
        /** @type {Set<string>} speakers whose connection is under way */
        this.connecting = new Set();
        /** @type {Map<string, number>} share of the volume per speaker (a group: its own volume / 100) */
        this.gains = new Map();
        /** @type {Map<string, number>} last reconnect of a speaker after it stopped by itself */
        this.lastResume = new Map();
        /** @type {import('node:child_process').ChildProcess | null} */
        this.proc = null;
        /** @type {Buffer[]} */
        this.chunks = [];
        this.buffered = 0;
        this.ended = false;
        this.starving = true;
        this.playing = false;
        this.volume = 50;
        /** @type {unknown} */
        this.timer = null;
        this.url = '';
        /** @type {HttpSource | null} */
        this.source = null;
        this.stderr = '';
        this.received = 0;
        this.exit = '';
        this.rtpBase = 0;
        /** Packets sent in this play */
        this.n = 0;
    }

    /** @returns {Member[]} The speakers of this output now */
    members() {
        if (this.o.members) {
            return this.o.members();
        }
        return [{ name: this.o.name, device: this.o.resolve ? this.o.resolve() : null, delayMs: this.o.delayMs || 0 }];
    }

    /** @returns {RaopSender | null} The speaker of a single output (the first one of a group) */
    get sender() {
        return this.senders.values().next().value || null;
    }

    /** @returns {number} RTP time of the next packet */
    get nextRtp() {
        return (this.rtpBase + this.n * FRAME_LENGTH) >>> 0;
    }

    /**
     * Plays a URL (what played before stops).
     *
     * @param {string} url - Stream URL
     * @param {number} volume - 0 … 100
     */
    async play(url, volume) {
        // what plays is ended without "stopped": a switch to a new URL keeps the output playing (an event "playing
        // false" in between made the adapter clear the url state after the new URL)
        await this.halt();
        const gen = ++this.generation;
        this.excluded.clear();
        // set before the speakers are read: a speaker added meanwhile (addMember) is connected only once
        this.active = true;
        this.url = url;
        this.volume = volume;
        const members = this.members();
        const found = members.filter(m => m.device);
        if (!found.length) {
            throw new Error(
                members.length > 1
                    ? 'none of the speakers is found in the network'
                    : 'the speaker is not found in the network',
            );
        }
        for (const m of members.filter(x => !x.device)) {
            this.o.log.warn(`${this.o.name}: ${m.name} is not found in the network, it plays without it`);
        }
        this.startFfmpeg(url, gen);
        this.rtpBase = crypto.randomInt(0x7fffffff);
        this.n = 0;
        const results = await Promise.allSettled(found.map(m => this.connectMember(m, this.rtpBase, gen)));
        if (gen !== this.generation) {
            return;
        }
        if (!this.senders.size) {
            await this.stop();
            const first = results.find(r => r.status === 'rejected');
            throw first && first.status === 'rejected' ? first.reason : new Error('no speaker connected');
        }
        results.forEach((r, i) => {
            if (r.status === 'rejected' && found.length > 1) {
                this.o.log.warn(`${this.o.name}: ${found[i].name} did not connect: ${r.reason?.message || r.reason}`);
            }
        });
        // also on a switch from one URL to the next, so the adapter shows the new URL
        this.playing = true;
        this.emit('playing', true);
        this.pace(gen);
    }

    /**
     * Connects one speaker; it joins the stream at the given RTP time.
     *
     * @param {Member} m - Speaker
     * @param {number} startRtp - RTP time of its first packet
     * @param {number} gen - Generation of this play
     */
    async connectMember(m, startRtp, gen) {
        if (this.connecting.has(m.name) || this.senders.has(m.name)) {
            return;
        }
        this.connecting.add(m.name);
        try {
            await this.connectSender(m, startRtp, gen);
        } finally {
            this.connecting.delete(m.name);
        }
    }

    /**
     * @param {Member} m - Speaker
     * @param {number} startRtp - RTP time of its first packet
     * @param {number} gen - Generation of this play
     */
    async connectSender(m, startRtp, gen) {
        const Sender = this.o.Sender || RaopSender;
        const sender = new Sender(/** @type {DeviceInfo} */ (m.device), {
            log: this.o.log,
            timers: this.o.timers,
            delayMs: m.delayMs || 0,
        });
        sender.on('failed', msg => this.onFailed(m, sender, msg, gen));
        sender.on('remote', (/** @type {string} */ command) => this.onRemote(m, sender, command, gen));
        this.gains.set(m.name, m.gain ?? 1);
        await sender.connect(startRtp, this.volumeOf(m.name));
        if (gen !== this.generation || this.excluded.has(m.name)) {
            await sender.stop();
            return;
        }
        this.senders.set(m.name, sender);
        this.evenOutLatency();
    }

    /**
     * The speakers of a group report how long they hold the audio (Audio-Latency of RECORD): a speaker with less gets
     * the difference as delay, so all play at the moment of the slowest. A speaker without the header gets nothing.
     */
    evenOutLatency() {
        const known = [...this.senders.values()].filter(s => typeof s.audioLatency === 'number');
        if (known.length < 2) {
            return;
        }
        const most = Math.max(...known.map(s => /** @type {number} */ (s.audioLatency)));
        for (const [name, s] of this.senders) {
            const extra = typeof s.audioLatency === 'number' ? most - s.audioLatency : 0;
            if (extra !== s.autoDelayFrames) {
                s.autoDelayFrames = extra;
                this.o.log.debug(
                    `${this.o.name}: ${name} reports ${s.audioLatency ?? '-'} samples latency, plays ${Math.round((extra * 1000) / SAMPLE_RATE)} ms later`,
                );
            }
        }
    }

    /**
     * A speaker was lost. A single output stops; in a group the others play on and the lost one is connected again.
     *
     * @param {Member} m - Speaker
     * @param {RaopSender} sender - Its sender
     * @param {string} msg - Why
     * @param {number} gen - Generation of the play it belongs to
     */
    onFailed(m, sender, msg, gen) {
        if (gen !== this.generation || this.senders.get(m.name) !== sender) {
            return;
        }
        this.senders.delete(m.name);
        void sender.stop();
        if (!this.senders.size) {
            this.emit('error', msg);
            void this.stop();
            return;
        }
        this.o.log.warn(`${this.o.name}: ${m.name}: ${msg}; the others play on, it is connected again in 10 s`);
        this.rejoin(m.name, gen, 10_000);
    }

    /**
     * An AirPlay 2 speaker can stop by itself and say so with a remote command (a JBL BAR sends "pbpr"/"pbal" and goes
     * quiet while the connection stays up): a fresh session brings it back into the running stream, at most once a
     * minute.
     *
     * @param {Member} m - Speaker
     * @param {RaopSender} sender - Its sender
     * @param {string} command - Remote command of the device
     * @param {number} gen - Generation of the play it belongs to
     */
    onRemote(m, sender, command, gen) {
        if (gen !== this.generation || command === 'nitm' || command === 'pitm') {
            return; // next / previous track: nothing stopped
        }
        if (Date.now() - (this.lastResume.get(m.name) || 0) < 60_000) {
            this.o.log.info(
                `${this.o.name}: ${m.name}: remote command "${command}", reconnected less than a minute ago`,
            );
            return;
        }
        this.lastResume.set(m.name, Date.now());
        this.o.log.info(`${this.o.name}: ${m.name} stopped by itself (remote command "${command}"), reconnecting`);
        if (this.senders.get(m.name) === sender) {
            this.senders.delete(m.name);
        }
        void sender.stop();
        this.rejoin(m.name, gen, 3000);
    }

    /**
     * Connects a speaker again into the running stream.
     *
     * @param {string} name - Name of the speaker
     * @param {number} gen - Generation of the play
     * @param {number} ms - Wait before
     */
    rejoin(name, gen, ms) {
        this.o.timers.setTimeout(() => {
            if (gen !== this.generation || this.excluded.has(name) || this.senders.has(name)) {
                return;
            }
            const m = this.members().find(x => x.name === name);
            if (!m?.device) {
                this.o.log.info(`${this.o.name}: ${name} is not found in the network, trying again in 30 s`);
                this.rejoin(name, gen, 30_000);
                return;
            }
            this.connectMember(m, this.nextRtp, gen).catch(e => {
                this.o.log.warn(`${this.o.name}: ${name} did not connect again: ${e.message}`);
                this.rejoin(name, gen, 30_000);
            });
        }, ms);
    }

    /**
     * Adds a speaker to what plays now: it joins the running stream at the current RTP time and plays in sync with
     * the others. Before the stream runs it is simply one of the speakers the play connects.
     *
     * @param {Member} m - Speaker (it must also be in what `members()` gives from now on)
     */
    async addMember(m) {
        this.excluded.delete(m.name);
        this.gains.set(m.name, m.gain ?? 1);
        if (!this.active || this.senders.has(m.name)) {
            return;
        }
        if (!m.device) {
            throw new Error(`${m.name} is not found in the network`);
        }
        await this.connectMember(m, this.nextRtp, this.generation);
        this.o.log.info(`${this.o.name}: ${m.name} joined`);
    }

    /**
     * Takes a speaker out of what plays (it plays something else now, e.g. on its own output). The output plays on
     * the others; with no speaker left it stops.
     *
     * @param {string} name - Name of the speaker
     */
    async dropMember(name) {
        this.excluded.add(name);
        const sender = this.senders.get(name);
        if (!sender) {
            return;
        }
        this.senders.delete(name);
        await sender.stop();
        this.o.log.info(`${this.o.name}: ${name} left (it plays something else now)`);
        if (!this.senders.size && this.playing) {
            await this.stop();
        }
    }

    /**
     * @param {string} url - URL
     * @param {number} gen - Generation of this play
     */
    startFfmpeg(url, gen) {
        this.chunks = [];
        this.buffered = 0;
        this.ended = false;
        this.starving = true;
        this.stderr = '';
        this.received = 0;
        this.exit = '';
        const web = fetchedByUs(url);
        this.o.log.debug(`${this.o.name}: ${this.o.ffmpegPath} ${ffmpegArgs(url).join(' ')}`);
        const proc = (this.o.spawn || spawn)(this.o.ffmpegPath, ffmpegArgs(url), {
            stdio: [web ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        });
        this.proc = proc;
        if (web && proc.stdin) {
            proc.stdin.on('error', () => undefined); // ffmpeg ended while bytes were on their way
            const source = new HttpSource(url, proc.stdin, {
                timers: this.o.timers,
                log: this.o.log,
                name: this.o.name,
                onFail: message => {
                    if (gen === this.generation) {
                        this.stderr = `${this.stderr}\n${message}`;
                    }
                },
            });
            this.source = source;
            source.start();
        }
        proc.stdout?.on('data', chunk => {
            if (gen !== this.generation) {
                return;
            }
            this.chunks.push(chunk);
            this.buffered += chunk.length;
            this.received += chunk.length;
            if (this.buffered > HIGH_WATER) {
                proc.stdout?.pause();
            }
        });
        proc.stderr?.on('data', d => {
            this.stderr = `${this.stderr}${d}`.slice(-500);
        });
        proc.on('error', e => {
            if (gen === this.generation) {
                this.stderr = e.message;
                this.ended = true;
            }
        });
        proc.on('close', (code, signal) => {
            if (gen === this.generation) {
                this.exit = signal ? `signal ${signal}` : `code ${code}`;
                this.ended = true;
            }
        });
    }

    /**
     * @param {number} bytes - Wanted bytes
     * @returns {Buffer} The oldest buffered audio
     */
    take(bytes) {
        const out = Buffer.alloc(bytes);
        let n = 0;
        while (n < bytes && this.chunks.length) {
            const c = this.chunks[0];
            const k = Math.min(c.length, bytes - n);
            c.copy(out, n, 0, k);
            n += k;
            if (k === c.length) {
                this.chunks.shift();
            } else {
                this.chunks[0] = c.subarray(k);
            }
        }
        this.buffered -= n;
        return out;
    }

    /**
     * Sends a frame every 8 ms with the same clock as the RTP time to every speaker; silence while the source is not
     * there (yet).
     *
     * @param {number} gen - Generation of this play
     */
    pace(gen) {
        const now = () => Number(process.hrtime.bigint()) / 1e9;
        let start = now();
        let lastSync = -10;
        const silence = alacFrame(Buffer.alloc(BYTES_PER_FRAME));
        const tick = () => {
            this.timer = null;
            if (gen !== this.generation) {
                return;
            }
            const t = now();
            if (t - (start + this.n * PACKET_SECONDS) > 0.5) {
                start = t - this.n * PACKET_SECONDS; // the event loop stood still: go on from now
            }
            while (start + this.n * PACKET_SECONDS <= t) {
                if (this.starving && (this.buffered >= PREFILL || (this.ended && this.buffered > 0))) {
                    this.starving = false;
                }
                let frame = silence;
                if (!this.starving && this.buffered >= BYTES_PER_FRAME) {
                    frame = alacFrame(this.take(BYTES_PER_FRAME));
                } else if (!this.starving && this.ended && this.buffered > 0) {
                    frame = alacFrame(this.take(BYTES_PER_FRAME));
                } else if (!this.starving) {
                    this.starving = true; // ran dry: wait for PREFILL again
                }
                const rtp = this.nextRtp;
                const sync = t - lastSync >= 1;
                for (const sender of this.senders.values()) {
                    if (sync || sender.needsFirstSync) {
                        sender.sendSync(rtp);
                    }
                    sender.sendAudio(rtp, frame);
                }
                if (sync) {
                    lastSync = t;
                }
                this.n++;
            }
            if (this.proc?.stdout?.isPaused() && this.buffered < LOW_WATER) {
                this.proc.stdout.resume();
            }
            if (this.ended && this.buffered <= 0) {
                const why = this.stderr.trim().split('\n').pop() || '';
                if (!this.received) {
                    // nothing came: ffmpeg did not start, crashed or refused the URL
                    this.emit(
                        'error',
                        `cannot play ${this.url}: ffmpeg ended without audio (${this.exit || 'no exit code'})${why ? `: ${why}` : ''}`,
                    );
                } else {
                    this.o.log.info(`${this.o.name}: end of the stream (${this.exit}${why ? `: ${why}` : ''})`);
                }
                void this.stop();
                return;
            }
            this.timer = this.o.timers.setTimeout(tick, 4);
        };
        tick();
    }

    /**
     * @param {string} name - Speaker
     * @returns {number} Its volume: the output volume times its share (a group), 0 … 100
     */
    volumeOf(name) {
        return Math.round(this.volume * (this.gains.get(name) ?? 1));
    }

    /** @param {number} volume - 0 … 100, for every speaker (in a group times its share) */
    async setVolume(volume) {
        this.volume = volume;
        await Promise.all([...this.senders].map(([name, s]) => s.setVolume(this.volumeOf(name))));
    }

    /**
     * The share of one speaker of a group (its own volume), while the group plays.
     *
     * @param {string} name - Speaker
     * @param {number} gain - 0 … 1
     */
    async setGain(name, gain) {
        this.gains.set(name, Math.max(0, Math.min(1, gain)));
        await this.senders.get(name)?.setVolume(this.volumeOf(name));
    }

    /** @param {boolean} playing - Plays now */
    setPlaying(playing) {
        if (this.playing !== playing) {
            this.playing = playing;
            this.emit('playing', playing);
        }
    }

    /** Stops what plays (TEARDOWN, ffmpeg ends). */
    async stop() {
        await this.halt();
        this.setPlaying(false);
    }

    /** Ends the current stream (TEARDOWN, ffmpeg ends) without the event "stopped": a new play follows. */
    async halt() {
        this.generation++;
        this.active = false;
        this.o.timers.clearTimeout(this.timer);
        this.timer = null;
        const senders = [...this.senders.values()];
        this.senders.clear();
        const proc = this.proc;
        this.proc = null;
        this.source?.stop();
        this.source = null;
        this.chunks = [];
        this.buffered = 0;
        if (proc && proc.exitCode === null) {
            proc.kill('SIGKILL');
        }
        await Promise.all(senders.map(s => s.stop()));
        if (senders.length) {
            this.o.log.debug(`${this.o.name}: stream ended`);
        }
    }
}

module.exports = {
    AirPlayOutput,
    DeviceBrowser,
    HttpSource,
    deviceOf,
    displayName,
    ffmpegArgs,
    OWN_MODEL,
    PREFILL,
    HIGH_WATER,
};
