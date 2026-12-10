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
 * One AirPlay output: plays URLs on one speaker.
 *
 * Events: `playing` (boolean) when it starts or stops, `error` (message) when a URL could not be played or the
 * speaker was lost.
 */
class AirPlayOutput extends EventEmitter {
    /**
     * @param {object} o - Options
     * @param {string} o.name - Name for the log
     * @param {string} o.ffmpegPath - ffmpeg binary
     * @param {Logger} o.log - Logger
     * @param {Timers} o.timers - Adapter timers
     * @param {() => DeviceInfo | null} o.resolve - The speaker now (address, port, TXT), null when not found
     * @param {typeof spawn} [o.spawn] - For tests
     * @param {typeof RaopSender} [o.Sender] - For tests
     */
    constructor(o) {
        super();
        this.o = o;
        this.generation = 0;
        /** @type {RaopSender | null} */
        this.sender = null;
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
        this.lastResume = 0;
        this.stderr = '';
        this.received = 0;
        this.exit = '';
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
        const device = this.o.resolve();
        if (!device) {
            throw new Error('the speaker is not found in the network');
        }
        this.url = url;
        this.volume = volume;
        this.startFfmpeg(url, gen);
        const Sender = this.o.Sender || RaopSender;
        const sender = new Sender(device, { log: this.o.log, timers: this.o.timers });
        this.sender = sender;
        sender.on('failed', msg => {
            if (gen === this.generation) {
                this.emit('error', msg);
                void this.stop();
            }
        });
        sender.on('remote', (/** @type {string} */ command) => this.onRemote(command, gen));
        const rtpBase = crypto.randomInt(0x7fffffff);
        try {
            await sender.connect(rtpBase, volume);
        } catch (e) {
            if (gen === this.generation) {
                await this.stop();
            }
            throw e;
        }
        if (gen !== this.generation) {
            await sender.stop();
            return;
        }
        // also on a switch from one URL to the next, so the adapter shows the new URL
        this.playing = true;
        this.emit('playing', true);
        this.pace(gen, rtpBase);
    }

    /**
     * An AirPlay 2 speaker can stop by itself and say so with a remote command (a JBL BAR sends "pbpr"/"pbal" and goes
     * quiet while the connection stays up): a fresh session brings it back, at most once a minute.
     *
     * @param {string} command - Remote command of the device
     * @param {number} gen - Generation of the play it belongs to
     */
    onRemote(command, gen) {
        if (gen !== this.generation || command === 'nitm' || command === 'pitm') {
            return; // next / previous track: nothing stopped
        }
        if (Date.now() - this.lastResume < 60_000) {
            this.o.log.info(`${this.o.name}: remote command "${command}", reconnected less than a minute ago`);
            return;
        }
        this.lastResume = Date.now();
        this.o.log.info(`${this.o.name}: the speaker stopped by itself (remote command "${command}"), reconnecting`);
        const url = this.url;
        this.o.timers.setTimeout(() => {
            if (gen === this.generation) {
                this.play(url, this.volume).catch(e => this.emit('error', e.message));
            }
        }, 3000);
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
     * Sends a frame every 8 ms with the same clock as the RTP time; silence while the source is not there (yet).
     *
     * @param {number} gen - Generation of this play
     * @param {number} rtpBase - RTP time of the first packet
     */
    pace(gen, rtpBase) {
        const now = () => Number(process.hrtime.bigint()) / 1e9;
        let start = now();
        let n = 0;
        let lastSync = -10;
        const silence = alacFrame(Buffer.alloc(BYTES_PER_FRAME));
        const tick = () => {
            this.timer = null;
            const sender = this.sender;
            if (gen !== this.generation || !sender) {
                return;
            }
            const t = now();
            if (t - (start + n * PACKET_SECONDS) > 0.5) {
                start = t - n * PACKET_SECONDS; // the event loop stood still: go on from now
            }
            while (start + n * PACKET_SECONDS <= t) {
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
                const rtp = (rtpBase + n * FRAME_LENGTH) >>> 0;
                if (t - lastSync >= 1 || sender.needsFirstSync) {
                    sender.sendSync(rtp);
                    lastSync = t;
                }
                sender.sendAudio(rtp, frame);
                n++;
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

    /** @param {number} volume - 0 … 100 */
    async setVolume(volume) {
        this.volume = volume;
        await this.sender?.setVolume(volume);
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
        this.o.timers.clearTimeout(this.timer);
        this.timer = null;
        const sender = this.sender;
        this.sender = null;
        const proc = this.proc;
        this.proc = null;
        this.source?.stop();
        this.source = null;
        this.chunks = [];
        this.buffered = 0;
        if (proc && proc.exitCode === null) {
            proc.kill('SIGKILL');
        }
        if (sender) {
            await sender.stop();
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
