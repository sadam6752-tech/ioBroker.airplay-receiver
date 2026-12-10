'use strict';

// The AirPlay 1 sender of the outputs (lib/raop-sender.js) against the receiver of this adapter (lib/receiver.js):
// RTSP handshake, plain and AES audio, volume, TEARDOWN; and the pieces it is built of.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { RaopReceiver } = require('../../lib/receiver');
const { macFor, decryptAesKey } = require('../../lib/raop-crypto');
const { escapeFrame } = require('../../lib/alac');
const {
    RaopSender,
    alacFrame,
    wrapAesKey,
    encryptPayload,
    volumeDb,
    parseTransport,
    ntpNow,
    FRAME_LENGTH,
} = require('../../lib/raop-sender');

const timers = {
    setTimeout: (cb, ms) => setTimeout(cb, ms),
    clearTimeout: h => clearTimeout(h),
    setInterval: (cb, ms) => setInterval(cb, ms),
    clearInterval: h => clearInterval(h),
};
const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const sleep = ms => new Promise(r => setTimeout(r, ms));

/**
 * @param {number} seed - Start value
 * @returns {Buffer} One packet of stereo s16le PCM with a pattern that shows every byte
 */
function pcmOf(seed) {
    const b = Buffer.alloc(FRAME_LENGTH * 4);
    for (let i = 0; i < FRAME_LENGTH * 2; i++) {
        b.writeInt16LE(((seed + i * 97) % 65536) - 32768, i * 2);
    }
    return b;
}

describe('AirPlay 1 sender (outputs)', function () {
    this.timeout(20_000);

    it('writes the same ALAC escape frame as the bit writer of the receiver side', () => {
        for (const seed of [0, 1234, 40000]) {
            const pcm = pcmOf(seed);
            const samples = new Int16Array(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.length));
            assert.deepEqual(alacFrame(pcm), escapeFrame(samples, 2, FRAME_LENGTH));
        }
    });

    it('wraps the AES key for the AirPort key and encrypts whole blocks only', () => {
        const key = crypto.randomBytes(16);
        assert.deepEqual(decryptAesKey(wrapAesKey(key)), key);
        const iv = crypto.randomBytes(16);
        const frame = crypto.randomBytes(37);
        const enc = encryptPayload(frame, key, iv);
        assert.equal(enc.length, 37);
        assert.deepEqual(enc.subarray(32), frame.subarray(32));
        const d = crypto.createDecipheriv('aes-128-cbc', key, iv).setAutoPadding(false);
        assert.deepEqual(Buffer.concat([d.update(enc.subarray(0, 32)), d.final()]), frame.subarray(0, 32));
        assert.deepEqual(encryptPayload(Buffer.from([1, 2, 3]), key, iv), Buffer.from([1, 2, 3]));
    });

    it('maps the volume to dB, reads the Transport header and keeps an NTP clock', () => {
        assert.equal(volumeDb(0), -144);
        assert.equal(volumeDb(100), 0);
        assert.equal(volumeDb(50), -15);
        assert.equal(volumeDb(250), 0);
        assert.deepEqual(parseTransport('RTP/AVP/UDP;unicast;server_port=6000;control_port=6001;timing_port=6002'), {
            server_port: '6000',
            control_port: '6001',
            timing_port: '6002',
        });
        const a = ntpNow();
        const unix = Number(a >> 32n) - 2208988800;
        assert.ok(Math.abs(unix - Date.now() / 1000) < 2);
        assert.ok(ntpNow() >= a);
    });

    it('shifts the sync packets by the delay of the speaker (it plays that much later)', () => {
        const sent = [];
        const make = delayMs => {
            const s = new RaopSender(
                { name: 'T', host: '127.0.0.1', port: 1, txt: {} },
                { log: quiet, timers, delayMs },
            );
            s.streaming = true;
            s.controlPort = 1;
            s.send = p => sent.push(p);
            return s;
        };
        make(0).sendSync(100000);
        make(100).sendSync(100000);
        const s = make(0);
        s.autoDelayFrames = 441;
        s.sendSync(100000);
        const [plain, delayed, auto] = sent;
        assert.equal(plain.readUInt32BE(16), 100000);
        assert.equal(plain.readUInt32BE(4), 100000 - 11025);
        // 100 ms = 4410 samples earlier counts as "now"
        assert.equal(delayed.readUInt32BE(16), 100000 - 4410);
        assert.equal(delayed.readUInt32BE(4), 100000 - 4410 - 11025);
        assert.equal(auto.readUInt32BE(16), 100000 - 441);
    });

    for (const [et, encrypted] of /** @type {const} */ ([
        ['0,4', false],
        ['0,1', true],
    ])) {
        it(`streams to an AirPlay 1 receiver (et=${et}: ${encrypted ? 'RSA/AES' : 'plain'}), with volume and TEARDOWN`, async () => {
            const receiver = new RaopReceiver({
                name: 'Test',
                mac: macFor('Test'),
                port: 0,
                holdMs: 200,
                idleMs: 5000,
                timers,
                log: quiet,
            });
            /** @type {Buffer[]} */
            const frames = [];
            const events = { volume: /** @type {number[]} */ ([]), sessions: 0, end: 0 };
            receiver.on('session', () => events.sessions++);
            receiver.on('frame', f => f && frames.push(f));
            receiver.on('volume', v => events.volume.push(v));
            receiver.on('end', () => events.end++);
            const port = await receiver.start();
            const sender = new RaopSender(
                { name: 'Test', host: '127.0.0.1', port, txt: { et } },
                { log: quiet, timers },
            );
            try {
                const rtp = 1000;
                await sender.connect(rtp, 40);
                assert.equal(sender.encrypt, encrypted);
                assert.equal(sender.audioLatency, 11025, 'Audio-Latency of RECORD is read');
                const sent = [];
                for (let n = 0; n < 60; n++) {
                    const frame = alacFrame(pcmOf(n * 1000));
                    sent.push(frame);
                    if (n === 0 || sender.needsFirstSync) {
                        sender.sendSync(rtp);
                    }
                    sender.sendAudio(rtp + n * FRAME_LENGTH, frame);
                    await sleep(2);
                }
                const deadline = Date.now() + 5000;
                while (frames.length < 40 && Date.now() < deadline) {
                    await sleep(50);
                }
                assert.equal(events.sessions, 1);
                assert.ok(frames.length >= 40, `${frames.length} frames arrived`);
                // the receiver hands out what was sent, decrypted
                for (const f of frames.slice(0, 40)) {
                    assert.ok(
                        sent.some(s => s.equals(f)),
                        'a received frame is one of the sent frames',
                    );
                }
                assert.ok(
                    events.volume.some(v => Math.abs(v - volumeDb(40)) < 0.01),
                    `volume ${events.volume}`,
                );
                await sender.setVolume(0);
                await sleep(100);
                assert.equal(events.volume.at(-1), -144);
            } finally {
                await sender.stop();
                await sleep(200);
                await receiver.stop();
            }
            assert.equal(events.end, 1, 'TEARDOWN ends the session');
        });
    }
});
