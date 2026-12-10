'use strict';

// AirPlay 2 of the outputs: SRP-6a, TLV8, the encrypted channel, binary plists (lib/hap.js), and the sender against a
// fake AirPlay 2 device that turns AirPlay 1 down, pairs, takes both SETUPs and gets sealed audio.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const dgram = require('node:dgram');
const net = require('node:net');
const hap = require('../../lib/hap');
const { RaopSender, alacFrame, needsAirPlay2, FRAME_LENGTH } = require('../../lib/raop-sender');

const timers = {
    setTimeout: (cb, ms) => setTimeout(cb, ms),
    clearTimeout: h => clearTimeout(h),
    setInterval: (cb, ms) => setInterval(cb, ms),
    clearInterval: h => clearInterval(h),
};
const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const { N, G, modPow, fromBytes, toBytes } = hap;

const sha512 = (...parts) => {
    const h = crypto.createHash('sha512');
    parts.forEach(p => h.update(p));
    return h.digest();
};
const pad = b => (b.length >= 384 ? b : Buffer.concat([Buffer.alloc(384 - b.length), b]));
const NB = toBytes(N);

/** The device side of SRP-6a (RFC 5054 with SHA-512), as a HomeKit accessory computes it */
class SrpServer {
    constructor(user, password) {
        this.salt = crypto.randomBytes(16);
        const x = fromBytes(sha512(this.salt, sha512(Buffer.from(`${user}:${password}`))));
        this.v = modPow(G, x, N);
        this.b = fromBytes(crypto.randomBytes(32));
        const k = fromBytes(sha512(NB, pad(toBytes(G))));
        this.B = toBytes((k * this.v + modPow(G, this.b, N)) % N);
        this.user = user;
    }
    /** @returns {Buffer | null} M2, null when M1 is wrong */
    verify(A, m1) {
        const u = fromBytes(sha512(pad(A), pad(this.B)));
        const S = modPow(fromBytes(A) * modPow(this.v, u, N), this.b, N);
        const K = sha512(toBytes(S));
        const hn = sha512(NB);
        const hg = sha512(toBytes(G));
        const xor = Buffer.from(hn.map((v, i) => v ^ hg[i]));
        const expected = sha512(xor, sha512(Buffer.from(this.user)), this.salt, A, this.B, K);
        if (!expected.equals(m1)) {
            return null;
        }
        this.K = K;
        return sha512(A, m1, K);
    }
}

/**
 * A fake AirPlay 2 device: ANNOUNCE → 403, transient pairing, encrypted RTSP, SETUP (session, stream), RECORD,
 * SET_PARAMETER, /feedback, TEARDOWN; audio on a UDP port.
 */
async function fakeDevice() {
    const log = { requests: [], packets: [], shk: null, volume: [], teardown: 0 };
    const audio = dgram.createSocket('udp4');
    audio.on('message', m => log.packets.push(m));
    await new Promise(r => audio.bind(0, '127.0.0.1', () => r(undefined)));
    const server = net.createServer(socket => {
        let pending = Buffer.alloc(0);
        /** @type {any} */
        let rx = null;
        /** @type {any} */
        let tx = null;
        let srp = null;
        const reply = (cseq, status, body = Buffer.alloc(0), extra = '') => {
            const head = `RTSP/1.0 ${status}\r\nCSeq: ${cseq}\r\n${extra}Content-Length: ${body.length}\r\n\r\n`;
            const raw = Buffer.concat([Buffer.from(head), body]);
            socket.write(tx ? tx.encrypt(raw) : raw);
        };
        socket.on('data', chunk => {
            pending = Buffer.concat([pending, rx ? rx.decrypt(chunk) : chunk]);
            for (;;) {
                const end = pending.indexOf('\r\n\r\n');
                if (end < 0) {
                    return;
                }
                const lines = pending.subarray(0, end).toString().split('\r\n');
                const headers = {};
                for (const l of lines.slice(1)) {
                    const i = l.indexOf(':');
                    headers[l.slice(0, i).trim().toLowerCase()] = l.slice(i + 1).trim();
                }
                const len = Number(headers['content-length']) || 0;
                if (pending.length < end + 4 + len) {
                    return;
                }
                const body = pending.subarray(end + 4, end + 4 + len);
                pending = pending.subarray(end + 4 + len);
                const [method, uri] = lines[0].split(' ');
                log.requests.push(`${method} ${uri.startsWith('rtsp') ? '<url>' : uri}`);
                const cseq = headers.cseq;
                if (method === 'OPTIONS') {
                    reply(cseq, '200 OK');
                } else if (method === 'ANNOUNCE') {
                    reply(cseq, '403 Forbidden');
                } else if (method === 'POST' && uri === '/auth-setup') {
                    reply(cseq, '403 Forbidden');
                } else if (method === 'POST' && uri === '/pair-setup') {
                    const t = hap.tlvDecode(body);
                    if (t.get(hap.TLV.State)[0] === 1) {
                        srp = new SrpServer('Pair-Setup', '3939');
                        reply(
                            cseq,
                            '200 OK',
                            hap.tlvEncode([
                                [hap.TLV.State, Buffer.from([2])],
                                [hap.TLV.Salt, srp.salt],
                                [hap.TLV.PublicKey, srp.B],
                            ]),
                        );
                    } else {
                        const m2 = srp.verify(t.get(hap.TLV.PublicKey), t.get(hap.TLV.Proof));
                        reply(
                            cseq,
                            '200 OK',
                            hap.tlvEncode(
                                m2
                                    ? [
                                          [hap.TLV.State, Buffer.from([4])],
                                          [hap.TLV.Proof, m2],
                                      ]
                                    : [[hap.TLV.Error, Buffer.from([2])]],
                            ),
                        );
                        if (m2) {
                            // from now on encrypted; the device writes with the client's read key
                            rx = new hap.HapCipher(hap.hkdf(srp.K, 'Control-Salt', 'Control-Write-Encryption-Key'));
                            tx = new hap.HapCipher(hap.hkdf(srp.K, 'Control-Salt', 'Control-Read-Encryption-Key'));
                        }
                    }
                } else if (method === 'SETUP') {
                    const p = hap.plistRead(body);
                    if (p.streams) {
                        log.shk = p.streams[0].shk;
                        log.stream = p.streams[0];
                        reply(
                            cseq,
                            '200 OK',
                            hap.plistWrite({ streams: [{ type: 96, dataPort: audio.address().port, controlPort: 1 }] }),
                        );
                    } else {
                        log.session = p;
                        reply(cseq, '200 OK', hap.plistWrite({ timingPort: 1 }), 'Session: 42\r\n');
                    }
                } else if (method === 'SET_PARAMETER') {
                    const text = body.toString();
                    const m = /volume: (-?[\d.]+)/.exec(text);
                    if (m) {
                        log.volume.push(Number(m[1]));
                    }
                    reply(cseq, '200 OK');
                } else if (method === 'TEARDOWN') {
                    log.teardown++;
                    reply(cseq, '200 OK');
                } else {
                    reply(cseq, '200 OK');
                }
            }
        });
        socket.on('error', () => undefined);
    });
    await new Promise(r => server.listen(0, '127.0.0.1', () => r(undefined)));
    return {
        port: server.address().port,
        log,
        close: () => {
            server.close();
            audio.close();
        },
    };
}

describe('AirPlay 2 (outputs)', function () {
    this.timeout(20_000);

    it('agrees on the SRP session key with a HomeKit device and checks its proof', () => {
        const server = new SrpServer('Pair-Setup', '3939');
        const client = new hap.SrpClient('Pair-Setup', '3939');
        const m1 = client.computeProof(server.salt, server.B);
        const m2 = server.verify(client.publicKey, m1);
        assert.ok(m2, 'the device accepts the proof');
        assert.ok(client.sessionKey.equals(server.K));
        assert.ok(client.verifyServerProof(m2));
        assert.ok(!client.verifyServerProof(Buffer.alloc(64)));
        const wrong = new hap.SrpClient('Pair-Setup', '0000');
        assert.equal(server.verify(wrong.publicKey, wrong.computeProof(server.salt, server.B)), null);
    });

    it('writes and reads TLV8, binary plists and the encrypted channel', () => {
        const t = hap.tlvDecode(
            hap.tlvEncode([
                [3, Buffer.alloc(600, 7)],
                [6, Buffer.from([1])],
            ]),
        );
        assert.equal(t.get(3).length, 600);
        assert.deepEqual(t.get(6), Buffer.from([1]));
        const value = {
            a: 'x',
            n: [1, 300, 70000, 2 ** 33],
            ok: true,
            no: false,
            d: Buffer.from([1, 2]),
            u: 'Тест',
            o: { k: 'v' },
        };
        assert.deepEqual(hap.plistRead(hap.plistWrite(value)), value);
        // 20 keys: more than 14 entries need the long count
        const big = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`k${i}`, i]));
        assert.deepEqual(hap.plistRead(hap.plistWrite(big)), big);
        assert.equal(hap.plistRead(Buffer.from('nothing')), null);
        const key = crypto.randomBytes(32);
        const tx = new hap.HapCipher(key);
        const rx = new hap.HapCipher(key);
        const data = crypto.randomBytes(2500);
        const enc = tx.encrypt(data);
        assert.equal(enc.length, 2500 + 3 * 18);
        assert.deepEqual(Buffer.concat([rx.decrypt(enc.subarray(0, 700)), rx.decrypt(enc.subarray(700))]), data);
        enc[5] ^= 1;
        assert.throws(() => new hap.HapCipher(key).decrypt(enc));
    });

    it('falls back to AirPlay 2 after ANNOUNCE 403: pairing, encrypted SETUP, sealed audio, volume, TEARDOWN', async () => {
        const device = await fakeDevice();
        needsAirPlay2.clear();
        const sender = new RaopSender(
            { name: 'JBL', host: '127.0.0.1', port: device.port, txt: { et: '0' } },
            { log: quiet, timers },
        );
        try {
            await sender.connect(5000, 30);
            assert.ok(sender.airplay2);
            assert.ok(needsAirPlay2.has(`127.0.0.1:${device.port}`), 'remembered as an AirPlay 2 device');
            assert.deepEqual(device.log.requests.slice(0, 5), [
                'OPTIONS *',
                'ANNOUNCE <url>',
                'POST /auth-setup',
                'POST /pair-setup',
                'POST /pair-setup',
            ]);
            assert.ok(device.log.requests.includes('RECORD <url>'));
            assert.equal(device.log.session.timingProtocol, 'NTP');
            assert.deepEqual(
                [device.log.stream.ct, device.log.stream.sr, device.log.stream.spf, device.log.stream.type],
                [2, 44100, FRAME_LENGTH, 96],
            );
            const frames = [];
            for (let n = 0; n < 20; n++) {
                const frame = alacFrame(Buffer.alloc(FRAME_LENGTH * 4, n));
                frames.push(frame);
                sender.sendAudio(5000 + n * FRAME_LENGTH, frame);
            }
            await sleep(300);
            assert.equal(device.log.packets.length, 20);
            device.log.packets.forEach((p, i) => {
                // header | ciphertext | tag | 8 byte nonce; AAD = timestamp + ssrc
                const nonce = Buffer.concat([Buffer.alloc(4), p.subarray(p.length - 8)]);
                const data = p.subarray(12, p.length - 24);
                const tag = p.subarray(p.length - 24, p.length - 8);
                const plain = hap.open(device.log.shk, nonce, data, tag, p.subarray(4, 12));
                assert.ok(plain.equals(frames[i]), `packet ${i} decrypts to its frame`);
                assert.equal(p.readUInt32BE(4), 5000 + i * FRAME_LENGTH);
            });
            assert.ok(device.log.volume.includes(-21), `volume ${device.log.volume}`);
            await sleep(2300);
            assert.ok(device.log.requests.includes('POST /feedback'), 'keep-alive');
        } finally {
            await sender.stop();
            await sleep(100);
            device.close();
        }
        assert.equal(device.log.teardown, 1);
        // the next connection goes straight to AirPlay 2
        const again = await fakeDevice();
        needsAirPlay2.add(`127.0.0.1:${again.port}`);
        const s2 = new RaopSender(
            { name: 'JBL', host: '127.0.0.1', port: again.port, txt: {} },
            { log: quiet, timers },
        );
        try {
            await s2.connect(1, 50);
            assert.equal(again.log.requests[0], 'POST /pair-setup');
        } finally {
            await s2.stop();
            again.close();
        }
    });
});
