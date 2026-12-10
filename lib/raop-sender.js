'use strict';

/*
 * The sending side of AirPlay (RAOP): this adapter plays a stream on an AirPlay speaker (an AV receiver, an
 * AirPort Express, a speaker with AirPlay). Ported from the sender of All2Play Audio (src/All2Play.Core, MIT, same
 * author): RTSP with OPTIONS, ANNOUNCE (SDP, AES key wrapped with RSA when the device wants it), SETUP, RECORD; ALAC
 * frames over RTP/UDP, sync packets on the control port, answers to timing requests, resends of lost packets, volume
 * with SET_PARAMETER and a keep-alive. A device that turns AirPlay 1 down (ANNOUNCE 403) gets AirPlay 2: transient
 * pairing (SRP, lib/hap.js), encrypted RTSP, SETUP with binary plists, ALAC sealed with ChaCha20-Poly1305, the event
 * channel, POST /feedback as keep-alive and "now playing" every minute.
 */

const crypto = require('node:crypto');
const dgram = require('node:dgram');
const net = require('node:net');
const { EventEmitter } = require('node:events');
const os = require('node:os');
const AIRPORT_KEY = require('./airport-key');
const {
    SrpClient,
    TLV,
    tlvEncode,
    tlvDecode,
    HapCipher,
    seal,
    open,
    nonceOf,
    hkdf,
    plistWrite,
    plistRead,
    describe,
} = require('./hap');

/**
 * @typedef {import('./types').Timers} Timers
 * @typedef {import('./types').Logger} Logger
 */

/** Samples per channel and packet; 44.1 kHz, 16 bit, stereo */
const FRAME_LENGTH = 352;
const SAMPLE_RATE = 44100;
/** fmtp of these frames in the SDP */
const FMTP = '352 0 16 40 10 14 2 255 0 0 44100';
/** iTunes convention: the receiver adds 77175 frames itself, 2 s in all */
const LATENCY_FRAMES = 11025;
/** Packets kept for resend requests */
const HISTORY = 1024;

/** Devices that only take AirPlay 2 (address:port), learned from an ANNOUNCE 403: no AirPlay 1 attempt again */
const needsAirPlay2 = new Set();

/** The device turned AirPlay 1 down (ANNOUNCE 403/470): it needs AirPlay 2 */
class AirPlay1Rejected extends Error {}

/** The device asks for a password */
class PasswordRequired extends Error {}

const publicKey = crypto.createPublicKey(crypto.createPrivateKey(AIRPORT_KEY));

/**
 * @param {Buffer} data - Bytes
 * @returns {string} Base64 without padding, as RAOP writes it
 */
function base64NoPad(data) {
    return data.toString('base64').replace(/=+$/, '');
}

/**
 * The AES session key wrapped with the public AirPort Express key (RSA-OAEP, SHA-1), for `a=rsaaeskey`.
 *
 * @param {Buffer} key - AES key
 * @returns {string} Base64 without padding
 */
function wrapAesKey(key) {
    return base64NoPad(
        crypto.publicEncrypt(
            { key: publicKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha1' },
            key,
        ),
    );
}

/**
 * AES-128-CBC with the session IV for every packet; only whole 16 byte blocks are encrypted.
 *
 * @param {Buffer} frame - ALAC frame
 * @param {Buffer} key - AES key
 * @param {Buffer} iv - AES IV
 * @returns {Buffer} Payload
 */
function encryptPayload(frame, key, iv) {
    const n = frame.length & ~15;
    if (!n) {
        return frame;
    }
    const cipher = crypto.createCipheriv('aes-128-cbc', key, iv).setAutoPadding(false);
    return Buffer.concat([cipher.update(frame.subarray(0, n)), cipher.final(), frame.subarray(n)]);
}

/**
 * A full ALAC frame in the "escape" form (the samples uncompressed), straight from 16 bit little endian stereo PCM.
 * The 23 header bits put every sample off the byte grid, so the bits go through an accumulator.
 *
 * @param {Buffer} pcm - FRAME_LENGTH × 2 samples, s16le, interleaved
 * @returns {Buffer} ALAC frame
 */
function alacFrame(pcm) {
    const samples = pcm.length >> 1;
    const out = Buffer.alloc(Math.ceil((23 + samples * 16 + 3) / 8));
    let acc = 0;
    let bits = 0;
    let pos = 0;
    const put = (/** @type {number} */ value, /** @type {number} */ n) => {
        acc = ((acc << n) | value) >>> 0;
        bits += n;
        while (bits >= 8) {
            bits -= 8;
            out[pos++] = (acc >>> bits) & 0xff;
        }
        acc &= (1 << bits) - 1;
    };
    // element CPE (3) · tag 0 (4) · unused (12) · no sample count (1) · no shift (2) · escape (1)
    put(1, 3);
    put(0, 4);
    put(0, 12);
    put(0, 1);
    put(0, 2);
    put(1, 1);
    for (let i = 0; i < samples; i++) {
        put(pcm.readUInt16LE(i * 2), 16);
    }
    put(7, 3);
    if (bits > 0) {
        out[pos++] = (acc << (8 - bits)) & 0xff;
    }
    return out.subarray(0, pos);
}

const NTP_EPOCH = 2208988800n;
const startNs = process.hrtime.bigint();
const startUnixNs = BigInt(Date.now()) * 1_000_000n;

/** @returns {bigint} NTP time now (seconds since 1900 in 32.32 fixed point), from a monotonic clock */
function ntpNow() {
    const ns = startUnixNs + (process.hrtime.bigint() - startNs);
    const seconds = ns / 1_000_000_000n + NTP_EPOCH;
    const fraction = ((ns % 1_000_000_000n) << 32n) / 1_000_000_000n;
    return (seconds << 32n) | fraction;
}

/**
 * @typedef {object} RtspResponse
 * @property {number} status - Status code
 * @property {string} reason - Reason phrase
 * @property {Record<string, string>} headers - Headers, lower case names
 * @property {Buffer} body - Body
 */

/** A minimal RTSP client for RAOP: one request at a time, digest or basic auth when the device asks. */
class RtspClient {
    /**
     * @param {string} host - Address
     * @param {number} port - Port
     * @param {Timers} timers - Adapter timers
     */
    constructor(host, port, timers) {
        this.host = host;
        this.port = port;
        this.timers = timers;
        /** @type {net.Socket | null} */
        this.socket = null;
        this.pending = Buffer.alloc(0);
        /** @type {((e?: Error) => void) | null} */
        this.wake = null;
        this.cseq = 0;
        /** @type {Record<string, string>} */
        this.common = {};
        this.session = '';
        this.password = '';
        this.localAddress = '';
        this.url = '';
        /** @type {Promise<unknown>} */
        this.queue = Promise.resolve();
        /** @type {{basic: boolean, realm: string, nonce: string} | null} */
        this.challenge = null;
        this.closed = false;
        /** @type {HapCipher | null} encryption after the AirPlay 2 pairing */
        this.tx = null;
        /** @type {HapCipher | null} */
        this.rx = null;
    }

    /**
     * From now on every request and response goes through the encrypted channel (after pairing).
     *
     * @param {Buffer} writeKey - Key of what we send
     * @param {Buffer} readKey - Key of what the device sends
     */
    enableEncryption(writeKey, readKey) {
        this.tx = new HapCipher(writeKey);
        this.rx = new HapCipher(readKey);
    }

    /** @param {number} [timeoutMs] - Connect timeout */
    async connect(timeoutMs = 5000) {
        await new Promise((resolve, reject) => {
            // the timeouts of the socket itself, not adapter timers: a TEARDOWN while the adapter stops must not
            // start an adapter timer ("setTimeout called, but adapter is shutting down")
            const socket = net.connect({ host: this.host, port: this.port, family: 4, timeout: timeoutMs });
            const onTimeout = () => {
                socket.destroy();
                reject(new Error(`no connection to ${this.host}:${this.port}`));
            };
            socket.once('timeout', onTimeout);
            socket.once('connect', () => {
                socket.off('timeout', onTimeout);
                socket.setTimeout(0);
                resolve(undefined);
            });
            socket.once('error', e => reject(e));
            this.socket = socket;
        });
        const socket = /** @type {net.Socket} */ (this.socket);
        socket.setNoDelay(true);
        socket.on('data', chunk => {
            try {
                const plain = this.rx ? this.rx.decrypt(chunk) : chunk;
                this.pending = Buffer.concat([this.pending, plain]);
            } catch (e) {
                this.closed = true;
                this.wake?.(new Error(`encrypted RTSP: ${e.message}`));
                return;
            }
            this.wake?.();
        });
        socket.on('error', () => undefined);
        socket.on('close', () => {
            this.closed = true;
            this.wake?.(new Error('connection closed'));
        });
        socket.on('timeout', () => this.wake?.(new Error('no RTSP answer within 10 s')));
        this.localAddress = String(socket.localAddress || '').replace(/^::ffff:/, '');
        this.url = `rtsp://${this.localAddress}/${crypto.randomInt(0x7fffffff)}`;
    }

    /**
     * @param {string} method - RTSP method
     * @param {string} [uri] - URI, default the session URL
     * @param {Record<string, string>} [headers] - Extra headers
     * @param {Buffer} [body] - Body
     * @param {string} [contentType] - Content type of the body
     * @returns {Promise<RtspResponse>} Response
     */
    request(method, uri, headers, body, contentType) {
        const run = async () => {
            let r = await this.send(method, uri || this.url, headers, body, contentType);
            if (r.status === 401 && this.password) {
                const h = r.headers['www-authenticate'] || '';
                const param = (/** @type {string} */ name) => new RegExp(`${name}="([^"]*)"`, 'i').exec(h)?.[1] || '';
                this.challenge = { basic: /^\s*basic/i.test(h), realm: param('realm'), nonce: param('nonce') };
                r = await this.send(method, uri || this.url, headers, body, contentType);
            }
            return r;
        };
        const next = this.queue.then(run, run);
        this.queue = next.catch(() => undefined);
        return next;
    }

    /**
     * @param {string} method - Method
     * @param {string} uri - URI
     * @returns {string} Authorization header, empty without a challenge
     */
    authorization(method, uri) {
        const c = this.challenge;
        if (!c || !this.password) {
            return '';
        }
        const user = 'iTunes';
        if (c.basic) {
            return `Basic ${Buffer.from(`${user}:${this.password}`).toString('base64')}`;
        }
        const md5 = (/** @type {string} */ s) => crypto.createHash('md5').update(s).digest('hex');
        const response = md5(`${md5(`${user}:${c.realm}:${this.password}`)}:${c.nonce}:${md5(`${method}:${uri}`)}`);
        return `Digest username="${user}", realm="${c.realm}", nonce="${c.nonce}", uri="${uri}", response="${response}"`;
    }

    /**
     * @param {string} method - Method
     * @param {string} uri - URI
     * @param {Record<string, string> | undefined} headers - Extra headers
     * @param {Buffer | undefined} body - Body
     * @param {string | undefined} contentType - Content type
     * @returns {Promise<RtspResponse>} Response
     */
    async send(method, uri, headers, body, contentType) {
        if (!this.socket || this.closed) {
            throw new Error('connection closed');
        }
        const lines = [`${method} ${uri} RTSP/1.0`, `CSeq: ${++this.cseq}`];
        for (const [k, v] of Object.entries(this.common)) {
            lines.push(`${k}: ${v}`);
        }
        if (this.session) {
            lines.push(`Session: ${this.session}`);
        }
        const auth = this.authorization(method, uri);
        if (auth) {
            lines.push(`Authorization: ${auth}`);
        }
        for (const [k, v] of Object.entries(headers || {})) {
            lines.push(`${k}: ${v}`);
        }
        if (body?.length) {
            if (contentType) {
                lines.push(`Content-Type: ${contentType}`);
            }
            lines.push(`Content-Length: ${body.length}`);
        }
        const raw = Buffer.concat([Buffer.from(`${lines.join('\r\n')}\r\n\r\n`), body || Buffer.alloc(0)]);
        this.socket.write(this.tx ? this.tx.encrypt(raw) : raw);
        return this.readResponse();
    }

    /** @returns {Promise<RtspResponse>} The next response */
    async readResponse() {
        const deadline = Date.now() + 10_000;
        for (;;) {
            const end = this.pending.indexOf('\r\n\r\n');
            if (end >= 0) {
                const lines = this.pending.subarray(0, end).toString('utf8').split('\r\n');
                /** @type {Record<string, string>} */
                const headers = {};
                for (const line of lines.slice(1)) {
                    const i = line.indexOf(':');
                    if (i > 0) {
                        headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
                    }
                }
                const length = Number(headers['content-length']) || 0;
                if (this.pending.length >= end + 4 + length) {
                    const body = Buffer.from(this.pending.subarray(end + 4, end + 4 + length));
                    this.pending = this.pending.subarray(end + 4 + length);
                    const [, code, ...reason] = lines[0].split(' ');
                    return { status: Number(code) || 0, reason: reason.join(' '), headers, body };
                }
            }
            if (this.closed) {
                throw new Error('connection closed');
            }
            const left = deadline - Date.now();
            if (left <= 0) {
                throw new Error('no RTSP answer within 10 s');
            }
            const socket = /** @type {net.Socket} */ (this.socket);
            socket.setTimeout(left);
            try {
                await new Promise((resolve, reject) => {
                    this.wake = e => {
                        this.wake = null;
                        if (e) {
                            reject(e);
                        } else {
                            resolve(undefined);
                        }
                    };
                });
            } finally {
                socket.setTimeout(0);
            }
        }
    }

    /** Closes the connection. */
    close() {
        this.closed = true;
        this.socket?.destroy();
        this.socket = null;
    }
}

/**
 * @param {string} t - Transport header
 * @returns {Record<string, string>} Its key=value parts, lower case keys
 */
function parseTransport(t) {
    /** @type {Record<string, string>} */
    const out = {};
    for (const part of String(t || '').split(';')) {
        const i = part.indexOf('=');
        if (i > 0) {
            const key = part.slice(0, i).trim().toLowerCase();
            out[key] ??= part.slice(i + 1).trim();
        }
    }
    return out;
}

/**
 * AirPlay volume for 0 … 100 %: -30 … 0 dB, 0 % is mute (-144).
 *
 * @param {number} percent - 0 … 100
 * @returns {number} dB
 */
function volumeDb(percent) {
    const p = Math.max(0, Math.min(100, Number(percent) || 0));
    return p <= 0 ? -144 : -30 + (30 * p) / 100;
}

/**
 * @typedef {object} DeviceInfo
 * @property {string} name - Name for the log
 * @property {string} host - IPv4 address
 * @property {number} port - RTSP port
 * @property {Record<string, string>} txt - TXT record of the `_raop._tcp` service
 */

/**
 * One stream to one AirPlay device (AirPlay 1, or AirPlay 2 when the device turns AirPlay 1 down).
 *
 * Events: `failed` (message) when the device is lost.
 */
class RaopSender extends EventEmitter {
    /**
     * @param {DeviceInfo} device - The device
     * @param {object} o - Options
     * @param {Logger} o.log - Logger
     * @param {Timers} o.timers - Adapter timers
     * @param {string} [o.password] - Password of the device
     * @param {number} [o.delayMs] - This speaker plays later by so much (to bring the speakers of a group together)
     */
    constructor(device, o) {
        super();
        this.device = device;
        this.log = o.log;
        this.timers = o.timers;
        this.password = o.password || '';
        /** Delay set by the user, in samples */
        this.delayFrames = Math.round(((Number(o.delayMs) || 0) * SAMPLE_RATE) / 1000);
        /** Delay that evens out the latency the speakers of a group report, in samples (set by the output) */
        this.autoDelayFrames = 0;
        /** @type {number | null} latency the device reports (Audio-Latency of RECORD), in samples */
        this.audioLatency = null;
        this.aesKey = crypto.randomBytes(16);
        this.aesIv = crypto.randomBytes(16);
        this.encrypt = false;
        /** @type {RtspClient | null} */
        this.rtsp = null;
        /** @type {dgram.Socket | null} */
        this.control = null;
        /** @type {dgram.Socket | null} */
        this.timing = null;
        this.audioPort = 0;
        this.controlPort = 0;
        this.seq = crypto.randomInt(0x10000);
        this.ssrc = crypto.randomInt(0x7fffffff);
        /** @type {Array<Buffer | undefined>} */
        this.history = new Array(HISTORY);
        this.firstPacket = true;
        this.firstSync = true;
        this.streaming = false;
        this.failed = false;
        this.volume = 50;
        /** @type {unknown} */
        this.keepAlive = null;
        this.timingRequests = 0;
        this.resendRequests = 0;
        this.airplay2 = false;
        /** @type {Buffer | null} ChaCha20-Poly1305 key of the AirPlay 2 audio */
        this.audioKey = null;
        this.audioNonce = 0n;
        /** @type {Buffer | null} SRP session key (keys of the event channel) */
        this.sessionKey = null;
        /** @type {net.Socket | null} */
        this.events = null;
        /** @type {unknown} */
        this.nowPlaying = null;
        this.startRtp = 0;
        this.lastRtp = 0;
    }

    /** @returns {string} Key of the device in the list of AirPlay 2 devices */
    get key() {
        return `${this.device.host}:${this.device.port}`;
    }

    /** @returns {boolean} The device accepts the RSA wrapped AES key (et contains 1) */
    get supportsRsa() {
        return String(this.device.txt.et || '')
            .split(',')
            .map(s => s.trim())
            .includes('1');
    }

    /** @returns {boolean} The device accepts unencrypted audio (et contains 0, or no et at all) */
    get supportsClear() {
        const et = this.device.txt.et;
        return (
            et === undefined ||
            String(et)
                .split(',')
                .map(s => s.trim())
                .includes('0')
        );
    }

    /**
     * Connects and starts the stream.
     *
     * @param {number} startRtp - RTP time of the first packet that will follow
     * @param {number} volume - 0 … 100
     */
    async connect(startRtp, volume) {
        this.volume = volume;
        this.startRtp = this.lastRtp = startRtp >>> 0;
        this.control = await this.udp(m => this.onControl(m));
        this.timing = await this.udp((m, rinfo) => this.onTiming(m, rinfo));
        if (needsAirPlay2.has(this.key)) {
            await this.connectAirPlay2(startRtp);
        } else {
            try {
                await this.connectAirPlay1(startRtp);
            } catch (e) {
                if (!(e instanceof AirPlay1Rejected)) {
                    throw e;
                }
                this.log.info(`${this.device.name}: AirPlay 1 turned down (${e.message}), trying AirPlay 2`);
                this.rtsp?.close();
                this.rtsp = null;
                await this.connectAirPlay2(startRtp);
                needsAirPlay2.add(this.key);
            }
        }
        this.streaming = true;
        await this.setVolume(volume);
        // a speaker that just woke up may ignore the first volume: say it again after a moment
        for (const ms of [1500, 3500]) {
            this.timers.setTimeout(() => {
                if (this.streaming && !this.failed) {
                    void this.setVolume(this.volume);
                }
            }, ms);
        }
        this.keepAlive = this.timers.setInterval(() => void this.ping(), this.airplay2 ? 2000 : 15_000);
        if (this.airplay2) {
            // some AirPlay 2 speakers stop after 10 min of a stream without "now playing" information
            this.timers.setTimeout(() => void this.sendNowPlaying(), 500);
            this.nowPlaying = this.timers.setInterval(() => void this.sendNowPlaying(), 60_000);
        }
    }

    /**
     * @param {string} userAgent - User-Agent
     * @returns {Promise<RtspClient>} A connected RTSP client with the common headers
     */
    async openRtsp(userAgent) {
        const rtsp = new RtspClient(this.device.host, this.device.port, this.timers);
        this.rtsp = rtsp;
        rtsp.password = this.password;
        await rtsp.connect();
        const clientId = crypto.randomBytes(8).toString('hex').toUpperCase();
        rtsp.common = {
            'User-Agent': userAgent,
            'Client-Instance': clientId,
            'DACP-ID': clientId,
            'Active-Remote': String(crypto.randomInt(0x7fffffff)),
        };
        return rtsp;
    }

    /**
     * AirPlay 1: OPTIONS, ANNOUNCE (SDP, the AES key wrapped with RSA when the device wants it), SETUP, RECORD.
     *
     * @param {number} startRtp - RTP time of the first packet
     */
    async connectAirPlay1(startRtp) {
        const rtsp = await this.openRtsp('iTunes/7.6.2 (Windows; N;)');
        this.encrypt = this.supportsRsa || !this.supportsClear;
        /** @type {Record<string, string>} */
        const optHeaders = this.encrypt ? { 'Apple-Challenge': base64NoPad(crypto.randomBytes(16)) } : {};
        this.checkAuth(await rtsp.request('OPTIONS', '*', optHeaders));

        let announce = await this.announce();
        if (announce.status === 403 || announce.status === 470) {
            // some devices want an (unchecked) auth-setup first
            const body = Buffer.concat([Buffer.from([1]), crypto.randomBytes(32)]);
            const auth = await rtsp.request('POST', '/auth-setup', undefined, body, 'application/octet-stream');
            if (auth.status === 200) {
                announce = await this.announce();
            }
            if (announce.status === 403 || announce.status === 470) {
                throw new AirPlay1Rejected(`ANNOUNCE ${announce.status}`);
            }
        }
        this.checkAuth(announce);
        this.expect(announce, 'ANNOUNCE');

        const setup = await rtsp.request('SETUP', undefined, {
            Transport:
                'RTP/AVP/UDP;unicast;interleaved=0-1;mode=record;' +
                `control_port=${this.portOf(this.control)};timing_port=${this.portOf(this.timing)}`,
        });
        this.expect(setup, 'SETUP');
        rtsp.session = (setup.headers.session || '1').split(';')[0].trim();
        const transport = parseTransport(setup.headers.transport || '');
        this.audioPort = Number(transport.server_port) || 6000;
        this.controlPort = Number(transport.control_port) || this.audioPort + 1;

        await this.record(startRtp);
        this.log.info(
            `${this.device.name}: AirPlay 1 stream started (audio ${this.audioPort}, control ${this.controlPort}, ` +
                `${this.encrypt ? 'RSA/AES' : 'unencrypted'})`,
        );
    }

    /** @param {number} startRtp - RTP time of the first packet */
    async record(startRtp) {
        const record = await /** @type {RtspClient} */ (this.rtsp).request('RECORD', undefined, {
            Range: 'npt=0-',
            'RTP-Info': `seq=${this.seq};rtptime=${startRtp >>> 0}`,
        });
        this.expect(record, 'RECORD');
        const latency = Number(record.headers['audio-latency']);
        if (Number.isFinite(latency) && latency > 0) {
            this.audioLatency = latency;
            this.log.debug(
                `${this.device.name}: Audio-Latency ${latency} (${Math.round((latency * 1000) / SAMPLE_RATE)} ms)`,
            );
        }
    }

    /**
     * AirPlay 2 (realtime audio, NTP timing): transient pairing, encrypted RTSP, SETUP of the session and of the
     * stream with binary plists, ALAC frames sealed with ChaCha20-Poly1305 and a key of our own.
     *
     * @param {number} startRtp - RTP time of the first packet
     */
    async connectAirPlay2(startRtp) {
        this.airplay2 = true;
        this.encrypt = false;
        const rtsp = await this.openRtsp('AirPlay/409.16');
        await this.pairTransient();

        const deviceId = [...crypto.randomBytes(6)].map(b => b.toString(16).padStart(2, '0').toUpperCase()).join(':');
        const r1 = await rtsp.request(
            'SETUP',
            undefined,
            undefined,
            plistWrite({
                deviceID: deviceId,
                macAddress: deviceId,
                sessionUUID: crypto.randomUUID().toUpperCase(),
                timingPort: this.portOf(this.timing),
                timingProtocol: 'NTP',
                isMultiSelectAirPlay: true,
                groupContainsGroupLeader: false,
                name: `ioBroker ${os.hostname()}`,
                model: 'ioBroker',
                osName: 'ioBroker',
                sourceVersion: '409.16',
            }),
            'application/x-apple-binary-plist',
        );
        this.expect(r1, 'SETUP (session)');
        if (r1.headers.session) {
            rtsp.session = r1.headers.session.split(';')[0].trim();
        }
        const p1 = /** @type {Record<string, unknown> | null} */ (plistRead(r1.body));
        this.log.debug(`${this.device.name}: SETUP 1 → ${describe(p1)}`);
        const eventPort = Number(p1?.eventPort) || 0;
        if (eventPort > 0) {
            this.connectEvents(eventPort);
        }

        // stream: realtime ALAC 44.1 kHz / 16 bit / stereo
        const shk = crypto.randomBytes(32);
        const r2 = await rtsp.request(
            'SETUP',
            undefined,
            undefined,
            plistWrite({
                streams: [
                    {
                        audioFormat: 0x40000, // ALAC/44100/16/2
                        audioMode: 'default',
                        controlPort: this.portOf(this.control),
                        ct: 2, // compression: ALAC
                        isMedia: true,
                        latencyMax: 88200,
                        latencyMin: 11025,
                        shk,
                        spf: FRAME_LENGTH,
                        sr: SAMPLE_RATE,
                        type: 96, // realtime
                        supportsDynamicStreamID: false,
                        streamConnectionID: crypto.randomInt(0x7fffffff),
                    },
                ],
            }),
            'application/x-apple-binary-plist',
        );
        this.expect(r2, 'SETUP (stream)');
        const p2 = /** @type {Record<string, unknown> | null} */ (plistRead(r2.body));
        this.log.debug(`${this.device.name}: SETUP 2 → ${describe(p2)}`);
        const s0 = /** @type {Record<string, unknown> | undefined} */ (
            Array.isArray(p2?.streams) ? p2.streams[0] : undefined
        );
        const dataPort = Number(s0?.dataPort) || 0;
        const controlPort = Number(s0?.controlPort) || 0;
        if (!dataPort) {
            throw new Error('SETUP: the device named no audio port');
        }
        this.audioPort = dataPort;
        this.controlPort = controlPort || dataPort + 1;
        this.audioKey = shk;
        await this.record(startRtp);
        this.log.info(
            `${this.device.name}: AirPlay 2 stream started (audio ${this.audioPort}, control ${this.controlPort}, ChaCha20-Poly1305)`,
        );
    }

    /** Transient pair-setup (no PIN), then encrypted RTSP. */
    async pairTransient() {
        const rtsp = /** @type {RtspClient} */ (this.rtsp);
        const headers = { 'X-Apple-HKP': '4' };
        const r1 = await rtsp.request(
            'POST',
            '/pair-setup',
            headers,
            tlvEncode([
                [TLV.Method, Buffer.from([0])],
                [TLV.State, Buffer.from([1])],
                [TLV.Flags, Buffer.from([0x10])],
            ]),
            'application/octet-stream',
        );
        if (r1.status === 470 || r1.status === 401 || r1.status === 403) {
            throw new Error(
                `pair-setup: ${r1.status} ${r1.reason} — the device lets only known devices play: set its AirPlay ` +
                    'access to "Everyone" (Apple TV: Settings → AirPlay → Allow Access; Mac: Allow AirPlay for)',
            );
        }
        if (r1.status !== 200) {
            throw new Error(`pair-setup: ${r1.status} ${r1.reason}`);
        }
        const t1 = tlvDecode(r1.body);
        this.pairingError(t1, 'M2');
        const salt = t1.get(TLV.Salt);
        const serverKey = t1.get(TLV.PublicKey);
        if (!salt || !serverKey) {
            throw new Error('pair-setup: no salt or key in the answer');
        }
        const srp = new SrpClient('Pair-Setup', '3939');
        const proof = srp.computeProof(salt, serverKey);
        const r2 = await rtsp.request(
            'POST',
            '/pair-setup',
            headers,
            tlvEncode([
                [TLV.State, Buffer.from([3])],
                [TLV.PublicKey, srp.publicKey],
                [TLV.Proof, proof],
            ]),
            'application/octet-stream',
        );
        if (r2.status !== 200) {
            throw new Error(`pair-setup M3: ${r2.status} ${r2.reason}`);
        }
        const t2 = tlvDecode(r2.body);
        this.pairingError(t2, 'M4');
        const serverProof = t2.get(TLV.Proof);
        if (!serverProof || !srp.verifyServerProof(serverProof)) {
            throw new Error('pair-setup: the device did not confirm the pairing');
        }
        const k = /** @type {Buffer} */ (srp.sessionKey);
        this.sessionKey = k;
        rtsp.enableEncryption(
            hkdf(k, 'Control-Salt', 'Control-Write-Encryption-Key'),
            hkdf(k, 'Control-Salt', 'Control-Read-Encryption-Key'),
        );
        this.log.debug(`${this.device.name}: transient pairing done`);
    }

    /**
     * @param {Map<number, Buffer>} tlv - Answer
     * @param {string} step - Step of the pairing
     */
    pairingError(tlv, step) {
        const e = tlv.get(TLV.Error);
        if (e?.length) {
            const reason =
                {
                    2: 'the device wants a PIN (set "Allow access: Everyone" or switch the PIN off)',
                    3: 'too many attempts, try again later',
                    6: 'the device is busy',
                }[e[0]] || `code ${e[0]}`;
            throw new Error(`pair-setup ${step}: ${reason}`);
        }
    }

    /**
     * The event channel the device asked for: it sends RTSP requests here (encrypted with the Events-Salt keys) and
     * gets "200 OK" for each; a remote command (it paused itself) is passed on as event `remote`.
     *
     * @param {number} port - Event port of the device
     */
    connectEvents(port) {
        const key = (/** @type {string} */ info) => hkdf(/** @type {Buffer} */ (this.sessionKey), 'Events-Salt', info);
        const keys = [key('Events-Write-Encryption-Key'), key('Events-Read-Encryption-Key')];
        /** @type {HapCipher | null} */
        let reader = null;
        /** @type {HapCipher | null} */
        let writer = null;
        let raw = Buffer.alloc(0);
        let pending = Buffer.alloc(0);
        const socket = net.connect({ host: this.device.host, port, family: 4 });
        this.events = socket;
        socket.on('error', e => this.log.debug(`${this.device.name}: event channel: ${e.message}`));
        socket.on('data', chunk => {
            try {
                if (!reader) {
                    raw = Buffer.concat([raw, chunk]);
                    if (raw.length < 2 || raw.length < 2 + raw.readUInt16LE(0) + 16) {
                        return;
                    }
                    // which of the two keys the device writes with is found on the first block
                    const n = raw.readUInt16LE(0);
                    for (let i = 0; i < 2 && !reader; i++) {
                        try {
                            open(
                                keys[i],
                                nonceOf(0n),
                                raw.subarray(2, 2 + n),
                                raw.subarray(2 + n, 2 + n + 16),
                                raw.subarray(0, 2),
                            );
                            reader = new HapCipher(keys[i]);
                            writer = new HapCipher(keys[1 - i]);
                        } catch {
                            // the other key
                        }
                    }
                    if (!reader) {
                        this.log.debug(`${this.device.name}: event channel cannot be decrypted`);
                        socket.destroy();
                        return;
                    }
                    chunk = raw;
                }
                pending = Buffer.concat([pending, reader.decrypt(chunk)]);
                for (;;) {
                    const end = pending.indexOf('\r\n\r\n');
                    if (end < 0) {
                        return;
                    }
                    const lines = pending.subarray(0, end).toString('utf8').split('\r\n');
                    /** @type {Record<string, string>} */
                    const headers = {};
                    for (const line of lines.slice(1)) {
                        const i = line.indexOf(':');
                        if (i > 0) {
                            headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
                        }
                    }
                    const length = Number(headers['content-length']) || 0;
                    if (pending.length < end + 4 + length) {
                        return;
                    }
                    const body = pending.subarray(end + 4, end + 4 + length);
                    pending = pending.subarray(end + 4 + length);
                    const plist = /** @type {Record<string, unknown> | null} */ (length ? plistRead(body) : null);
                    this.log.debug(`${this.device.name}: event "${lines[0]}"${plist ? ` ${describe(plist)}` : ''}`);
                    const answer = Buffer.from(
                        `RTSP/1.0 200 OK\r\nCSeq: ${headers.cseq || '0'}\r\nServer: AirTunes/366.0\r\nContent-Length: 0\r\n\r\n`,
                    );
                    socket.write(/** @type {HapCipher} */ (writer).encrypt(answer));
                    if (plist?.type === 'sendMediaRemoteCommand' && plist.value !== undefined) {
                        this.emit('remote', String(plist.value));
                    }
                }
            } catch (e) {
                this.log.debug(`${this.device.name}: event channel: ${e.message}`);
                socket.destroy();
            }
        });
    }

    /** Title and progress, as a music player sends them (DMAP metadata + "progress"); AirPlay 2 needs it. */
    async sendNowPlaying() {
        if (!this.rtsp || !this.streaming || this.failed) {
            return;
        }
        const dmap = (/** @type {string} */ tag, /** @type {Buffer} */ data) => {
            const head = Buffer.alloc(8);
            head.write(tag, 0, 'ascii');
            head.writeUInt32BE(data.length, 4);
            return Buffer.concat([head, data]);
        };
        try {
            const now = this.lastRtp >>> 0;
            const rtpInfo = { 'RTP-Info': `rtptime=${now}` };
            const meta = dmap(
                'mlit',
                Buffer.concat([
                    dmap('minm', Buffer.from('ioBroker')),
                    dmap('asar', Buffer.from('AirPlay output')),
                    dmap('asal', Buffer.from(os.hostname())),
                ]),
            );
            await this.rtsp.request('SET_PARAMETER', undefined, rtpInfo, meta, 'application/x-dmap-tagged');
            // the "track" runs from the start of the stream to one day later
            const end = (this.startRtp + SAMPLE_RATE * 86400) >>> 0;
            await this.rtsp.request(
                'SET_PARAMETER',
                undefined,
                rtpInfo,
                Buffer.from(`progress: ${this.startRtp}/${now}/${end}\r\n`),
                'text/parameters',
            );
        } catch (e) {
            this.log.debug(`${this.device.name}: now playing: ${e.message}`);
        }
    }

    /** @returns {Promise<RtspResponse>} Answer to ANNOUNCE */
    announce() {
        const rtsp = /** @type {RtspClient} */ (this.rtsp);
        const lines = [
            'v=0',
            `o=iTunes ${crypto.randomInt(0x7fffffff)} 0 IN IP4 ${rtsp.localAddress}`,
            's=iTunes',
            `c=IN IP4 ${this.device.host}`,
            't=0 0',
            'm=audio 0 RTP/AVP 96',
            'a=rtpmap:96 AppleLossless',
            `a=fmtp:96 ${FMTP}`,
        ];
        if (this.encrypt) {
            lines.push(`a=rsaaeskey:${wrapAesKey(this.aesKey)}`, `a=aesiv:${base64NoPad(this.aesIv)}`);
        }
        return rtsp.request(
            'ANNOUNCE',
            undefined,
            undefined,
            Buffer.from(`${lines.join('\r\n')}\r\n`),
            'application/sdp',
        );
    }

    /**
     * @param {(msg: Buffer, rinfo: dgram.RemoteInfo) => void} onMessage - Handler
     * @returns {Promise<dgram.Socket>} A bound UDP socket on a free port
     */
    async udp(onMessage) {
        const socket = dgram.createSocket('udp4');
        socket.on('message', onMessage);
        socket.on('error', () => undefined);
        await new Promise(resolve => socket.bind(0, () => resolve(undefined)));
        return socket;
    }

    /**
     * @param {dgram.Socket | null} s - Socket
     * @returns {number} Its port
     */
    portOf(s) {
        return s ? s.address().port : 0;
    }

    /** @param {RtspResponse} r - Response */
    checkAuth(r) {
        if (r.status === 401) {
            throw new PasswordRequired(`${this.device.name} asks for a password`);
        }
    }

    /**
     * @param {RtspResponse} r - Response
     * @param {string} step - What was asked
     */
    expect(r, step) {
        if (r.status !== 200) {
            throw new Error(`${step}: ${r.status} ${r.reason}`);
        }
    }

    /** @param {number} percent - 0 … 100 */
    async setVolume(percent) {
        this.volume = Math.max(0, Math.min(100, Number(percent) || 0));
        if (!this.rtsp || !this.streaming) {
            return;
        }
        try {
            const body = Buffer.from(`volume: ${volumeDb(this.volume).toFixed(6)}\r\n`);
            await this.rtsp.request('SET_PARAMETER', undefined, undefined, body, 'text/parameters');
        } catch (e) {
            this.fail(`volume: ${e.message}`);
        }
    }

    /** Keep-alive: OPTIONS every 15 s; a failure means the device is gone. */
    async ping() {
        try {
            const r = this.airplay2
                ? await this.rtsp?.request('POST', '/feedback')
                : await this.rtsp?.request('OPTIONS', '*');
            if (r && r.status !== 200) {
                this.log.debug(`${this.device.name}: keep-alive ${r.status} ${r.reason}`);
            }
        } catch (e) {
            this.fail(`connection lost: ${e.message}`);
        }
    }

    /** @returns {boolean} The next packet must be preceded by the first sync */
    get needsFirstSync() {
        return this.firstSync;
    }

    /**
     * Sync packet: which RTP time is "now" (before the first packet and once per second).
     *
     * @param {number} rtpNow - RTP time of the packet that is sent now
     */
    sendSync(rtpNow) {
        if (!this.streaming || this.failed) {
            return;
        }
        // a delay tells the device that an earlier RTP time is "now": it plays everything that much later
        const now = (rtpNow - this.delayFrames - this.autoDelayFrames) >>> 0;
        const p = Buffer.alloc(20);
        p[0] = this.firstSync ? 0x90 : 0x80;
        p[1] = 0xd4;
        p.writeUInt16BE(7, 2);
        p.writeUInt32BE((now - LATENCY_FRAMES) >>> 0, 4);
        p.writeBigUInt64BE(ntpNow(), 8);
        p.writeUInt32BE(now, 16);
        this.firstSync = false;
        this.send(p, this.controlPort);
    }

    /**
     * @param {number} rtpTime - RTP time of the frame
     * @param {Buffer} frame - ALAC frame
     */
    sendAudio(rtpTime, frame) {
        if (!this.streaming || this.failed) {
            return;
        }
        this.lastRtp = rtpTime >>> 0;
        const head = Buffer.alloc(12);
        head[0] = 0x80;
        head[1] = this.firstPacket ? 0xe0 : 0x60;
        head.writeUInt16BE(this.seq, 2);
        head.writeUInt32BE(rtpTime >>> 0, 4);
        head.writeUInt32BE(this.ssrc, 8);
        /** @type {Buffer} */
        let p;
        if (this.audioKey) {
            // AirPlay 2: header | ciphertext | tag | 8 byte nonce; AAD = timestamp + ssrc (bytes 4 … 11)
            const nonce = nonceOf(this.audioNonce++);
            const { data, tag } = seal(this.audioKey, nonce, frame, head.subarray(4, 12));
            p = Buffer.concat([head, data, tag, nonce.subarray(4)]);
        } else {
            const payload = this.encrypt ? encryptPayload(frame, this.aesKey, this.aesIv) : frame;
            p = Buffer.concat([head, payload]);
        }
        this.firstPacket = false;
        this.history[this.seq % HISTORY] = p;
        this.seq = (this.seq + 1) & 0xffff;
        this.send(p, this.audioPort);
    }

    /**
     * @param {Buffer} packet - Packet
     * @param {number} port - Port of the device
     */
    send(packet, port) {
        try {
            this.control?.send(packet, port, this.device.host);
        } catch {
            // the RTSP keep-alive notices a dead device
        }
    }

    /**
     * A timing request (0xd2): answer with our clock (0xd3).
     *
     * @param {Buffer} req - Request
     * @param {dgram.RemoteInfo} rinfo - Sender
     */
    onTiming(req, rinfo) {
        if (req.length < 32 || (req[1] & 0x7f) !== 0x52) {
            return;
        }
        const received = ntpNow();
        const p = Buffer.alloc(32);
        p[0] = 0x80;
        p[1] = 0xd3;
        p.writeUInt16BE(7, 2);
        req.copy(p, 8, 24, 32); // origin = their transmit time
        p.writeBigUInt64BE(received, 16);
        p.writeBigUInt64BE(ntpNow(), 24);
        this.timingRequests++;
        try {
            this.timing?.send(p, rinfo.port, rinfo.address);
        } catch {
            // closed
        }
    }

    /**
     * A resend request (0xd5): the lost packets again, wrapped in 0xd6, from the history.
     *
     * @param {Buffer} m - Request
     */
    onControl(m) {
        if (m.length < 8 || (m[1] & 0x7f) !== 0x55) {
            return;
        }
        const first = m.readUInt16BE(4);
        const count = m.readUInt16BE(6);
        this.resendRequests++;
        for (let i = 0; i < count && i < HISTORY; i++) {
            const sq = (first + i) & 0xffff;
            const orig = this.history[sq % HISTORY];
            if (!orig || orig.readUInt16BE(2) !== sq) {
                continue;
            }
            const p = Buffer.alloc(4 + orig.length);
            p[0] = 0x80;
            p[1] = 0xd6;
            p.writeUInt16BE(1, 2);
            orig.copy(p, 4);
            p[5] &= 0x7f; // no marker bit in a resent packet
            this.send(p, this.controlPort);
        }
    }

    /** @param {string} message - Why */
    fail(message) {
        if (this.failed) {
            return;
        }
        this.failed = true;
        this.streaming = false;
        this.emit('failed', message);
    }

    /** TEARDOWN and close. */
    async stop() {
        this.timers.clearInterval(this.keepAlive);
        this.keepAlive = null;
        this.timers.clearInterval(this.nowPlaying);
        this.nowPlaying = null;
        this.events?.destroy();
        this.events = null;
        if (this.streaming && this.rtsp) {
            try {
                await this.rtsp.request('TEARDOWN');
            } catch {
                // the device is gone already
            }
        }
        this.streaming = false;
        this.rtsp?.close();
        this.rtsp = null;
        for (const s of [this.control, this.timing]) {
            try {
                s?.close();
            } catch {
                // closed
            }
        }
        this.control = null;
        this.timing = null;
    }
}

module.exports = {
    needsAirPlay2,
    RaopSender,
    RtspClient,
    AirPlay1Rejected,
    PasswordRequired,
    alacFrame,
    wrapAesKey,
    encryptPayload,
    volumeDb,
    ntpNow,
    parseTransport,
    FRAME_LENGTH,
    SAMPLE_RATE,
    LATENCY_FRAMES,
};
