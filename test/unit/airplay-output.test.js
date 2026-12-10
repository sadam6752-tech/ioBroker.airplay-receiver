'use strict';

// AirPlay outputs (lib/airplay-output.js): ffmpeg → PCM → paced ALAC frames, with a fake ffmpeg and a fake sender;
// the mDNS filter; the output table (lib/config.js); the cards in the tab Devices.

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const http = require('node:http');
const { AirPlayOutput, HttpSource, deviceOf, ffmpegArgs, displayName, OWN_MODEL } = require('../../lib/airplay-output');
const { alacFrame, FRAME_LENGTH } = require('../../lib/raop-sender');
const { normalizeOutputs, addOutputRows } = require('../../lib/config');
const { outputCardOf, AirplayDeviceManagement } = require('../../lib/device-management');
const { DM_TEXTS } = require('../../lib/dm-texts');

const timers = {
    setTimeout: (cb, ms) => setTimeout(cb, ms),
    clearTimeout: h => clearTimeout(h),
    setInterval: (cb, ms) => setInterval(cb, ms),
    clearInterval: h => clearInterval(h),
};
const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const sleep = ms => new Promise(r => setTimeout(r, ms));

/** A sender that records what it gets */
class FakeSender extends EventEmitter {
    constructor(device) {
        super();
        this.device = device;
        this.frames = [];
        this.syncs = 0;
        this.firstSync = true;
        this.volume = -1;
        this.stopped = false;
    }
    async connect(rtp, volume) {
        this.rtp = rtp;
        this.volume = volume;
        FakeSender.last = this;
    }
    get needsFirstSync() {
        return this.firstSync;
    }
    sendSync() {
        this.firstSync = false;
        this.syncs++;
    }
    sendAudio(rtp, frame) {
        this.frames.push([rtp, frame]);
    }
    async setVolume(v) {
        this.volume = v;
    }
    async stop() {
        this.stopped = true;
    }
}

/** A fake ffmpeg: stdout is fed by the test */
function fakeSpawn() {
    const procs = [];
    const spawn = (bin, args) => {
        const p = new EventEmitter();
        p.stdin = new PassThrough();
        p.stdout = new PassThrough();
        p.stderr = new PassThrough();
        p.exitCode = null;
        p.args = args;
        p.kill = () => {
            p.exitCode = 0;
            p.emit('close', 0);
        };
        p.finish = msg => {
            if (msg) {
                p.stderr.write(msg);
            }
            p.stdout.end();
            p.exitCode = 0;
            setTimeout(() => p.emit('close', 0), 5);
        };
        procs.push(p);
        return p;
    };
    return { spawn, procs };
}

/** @param {number} k - Value of every sample */
const pcm = (k, packets) => Buffer.alloc(FRAME_LENGTH * 4 * packets, k);

function output(over = {}) {
    const f = fakeSpawn();
    const out = new AirPlayOutput({
        name: 'Onkyo',
        ffmpegPath: 'ffmpeg',
        log: quiet,
        timers,
        resolve: () => ({ name: 'Onkyo', host: '192.168.1.32', port: 5000, txt: { et: '0,4' } }),
        spawn: /** @type {any} */ (f.spawn),
        Sender: /** @type {any} */ (FakeSender),
        ...over,
    });
    return { out, procs: f.procs };
}

describe('AirPlay outputs', function () {
    this.timeout(20_000);

    it('asks ffmpeg for PCM 44.1 kHz stereo; a web stream comes through stdin, a file by its path', () => {
        const web = ffmpegArgs('http://radio/stream');
        assert.deepEqual(web.slice(-8), ['-vn', '-f', 's16le', '-ar', '44100', '-ac', '2', 'pipe:1']);
        assert.equal(web[web.indexOf('-i') + 1], 'pipe:0');
        assert.equal(ffmpegArgs('https://radio/stream')[web.indexOf('-i') + 1], 'pipe:0');
        const file = ffmpegArgs('/tmp/a.mp3');
        assert.equal(file[file.indexOf('-i') + 1], '/tmp/a.mp3');
    });

    it('fetches a web stream itself: redirect, 404, and a live stream that breaks off is fetched again', async () => {
        let live = 0;
        const server = http.createServer((req, res) => {
            if (req.url === '/moved') {
                res.writeHead(302, { Location: '/file' });
                res.end();
            } else if (req.url === '/file') {
                res.writeHead(200, { 'Content-Length': '5' });
                res.end('hello');
            } else if (req.url === '/live') {
                live++;
                res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
                res.end(`part${live}`);
            } else {
                res.writeHead(404);
                res.end();
            }
        });
        await new Promise(r => server.listen(0, '127.0.0.1', () => r(undefined)));
        const base = `http://127.0.0.1:${/** @type {any} */ (server.address()).port}`;
        /** @param {string} path */
        const fetch = path =>
            new Promise(resolve => {
                const sink = new PassThrough();
                let data = '';
                const fails = [];
                sink.on('data', d => (data += d));
                const src = new HttpSource(`${base}${path}`, sink, {
                    timers,
                    log: quiet,
                    name: 'T',
                    onFail: m => fails.push(m),
                });
                sink.on('finish', () => resolve({ data, fails, src }));
                src.start();
                setTimeout(() => {
                    src.stop();
                    resolve({ data, fails, src });
                }, 5000);
            });
        try {
            const moved = await fetch('/moved');
            assert.equal(moved.data, 'hello');
            assert.deepEqual(moved.fails, []);
            const missing = await fetch('/nothing');
            assert.deepEqual(missing.fails, ['HTTP 404 Not Found']);
            const broken = await fetch('/live');
            assert.match(broken.data, /^part1part2/);
            assert.ok(live >= 2, 'fetched again after the break');
        } finally {
            server.close();
        }
    });

    it('sends silence until the stream is there, then its frames in order, paced every 8 ms', async () => {
        const { out, procs } = output();
        const playing = [];
        out.on('playing', p => playing.push(p));
        await out.play('/tmp/radio.mp3', 35);
        const sender = FakeSender.last;
        assert.equal(sender.volume, 35);
        assert.deepEqual(sender.device, { name: 'Onkyo', host: '192.168.1.32', port: 5000, txt: { et: '0,4' } });
        assert.deepEqual(playing, [true]);
        await sleep(60);
        const silence = alacFrame(Buffer.alloc(FRAME_LENGTH * 4));
        assert.ok(sender.frames.length >= 3, 'frames go out while the stream is not there yet');
        assert.ok(sender.frames.every(([, f]) => f.equals(silence)));
        procs[0].stdout.write(pcm(7, 50));
        await sleep(300);
        const sound = alacFrame(Buffer.alloc(FRAME_LENGTH * 4, 7));
        assert.ok(
            sender.frames.some(([, f]) => f.equals(sound)),
            'the stream plays',
        );
        // RTP times follow one another by one frame
        for (let i = 1; i < sender.frames.length; i++) {
            assert.equal((sender.frames[i][0] - sender.frames[i - 1][0]) >>> 0, FRAME_LENGTH);
        }
        assert.ok(sender.syncs >= 1);
        // about 125 packets per second
        const before = sender.frames.length;
        await sleep(400);
        const rate = (sender.frames.length - before) / 0.4;
        assert.ok(rate > 90 && rate < 160, `rate ${rate}/s`);
        await out.setVolume(60);
        assert.equal(sender.volume, 60);
        await out.stop();
        assert.ok(sender.stopped);
        assert.deepEqual(playing, [true, false]);
    });

    it('stops at the end of the stream, after the buffered audio', async () => {
        const { out, procs } = output();
        const playing = [];
        out.on('playing', p => playing.push(p));
        await out.play('/tmp/a.mp3', 50);
        procs[0].stdout.write(pcm(3, 10));
        procs[0].finish();
        const deadline = Date.now() + 3000;
        while (playing.length < 2 && Date.now() < deadline) {
            await sleep(20);
        }
        assert.deepEqual(playing, [true, false]);
        const sound = alacFrame(Buffer.alloc(FRAME_LENGTH * 4, 3));
        assert.equal(FakeSender.last.frames.filter(([, f]) => f.equals(sound)).length, 10);
        assert.ok(FakeSender.last.stopped);
    });

    it('reports a URL that ffmpeg cannot open', async () => {
        const { out, procs } = output();
        const errors = [];
        out.on('error', e => errors.push(e));
        await out.play('/tmp/missing.mp3', 50);
        procs[0].finish('/tmp/missing.mp3: No such file or directory\n');
        const deadline = Date.now() + 3000;
        while (!errors.length && Date.now() < deadline) {
            await sleep(20);
        }
        assert.match(errors[0], /ffmpeg ended without audio \(code 0\): \/tmp\/missing.mp3: No such file/);
        assert.equal(out.playing, false);
    });

    it('pauses ffmpeg while seconds of audio wait, and goes on when they are played', async () => {
        const { out, procs } = output();
        await out.play('/tmp/long.mp3', 50);
        procs[0].stdout.write(pcm(1, 600)); // about 4.8 s
        await sleep(50);
        assert.ok(procs[0].stdout.isPaused(), 'paused above 3 s');
        await out.stop();
    });

    it('refuses to play when the speaker is not in the network, and a new URL replaces the old one', async () => {
        const gone = output({ resolve: () => null });
        await assert.rejects(gone.out.play('/tmp/x.mp3', 50), /not found in the network/);
        const { out, procs } = output();
        await out.play('/tmp/a.mp3', 50);
        const first = FakeSender.last;
        await out.play('/tmp/b.mp3', 50);
        assert.ok(first.stopped);
        assert.equal(procs[0].exitCode, 0, 'the first ffmpeg ends');
        assert.equal(procs.length, 2);
        await out.stop();
    });

    it('switches from one URL to the next without "stopped" in between', async () => {
        const { out, procs } = output();
        const playing = [];
        out.on('playing', p => playing.push([p, out.url]));
        await out.play('/tmp/a.mp3', 50);
        const first = FakeSender.last;
        await out.play('/tmp/b.mp3', 50);
        assert.ok(first.stopped, 'the first stream ended');
        assert.equal(procs[0].exitCode, 0);
        assert.deepEqual(playing, [
            [true, '/tmp/a.mp3'],
            [true, '/tmp/b.mp3'],
        ]);
        assert.equal(out.playing, true);
        await out.stop();
        assert.deepEqual(playing.at(-1), [false, '/tmp/b.mp3']);
    });

    it('takes AirPlay speakers from mDNS and leaves the receivers of this adapter out', () => {
        const onkyo = deviceOf({
            name: '0009B0E1218A@Onkyo TX-NR555',
            port: 5000,
            addresses: ['fe80::209:b0ff:fee1:218a', '192.168.1.32'],
            txt: { et: '0,4', am: 'TX-NR555' },
        });
        assert.deepEqual(onkyo, {
            instance: '0009B0E1218A@Onkyo TX-NR555',
            name: 'Onkyo TX-NR555',
            host: '192.168.1.32',
            port: 5000,
            txt: { et: '0,4', am: 'TX-NR555' },
            model: 'TX-NR555',
        });
        assert.equal(
            deviceOf({ name: 'A@Gast', port: 4000, addresses: ['192.168.1.88'], txt: { am: OWN_MODEL } }),
            null,
        );
        assert.equal(deviceOf({ name: 'A@v6', port: 4000, addresses: ['fe80::1'], txt: {} }), null);
        assert.equal(
            deviceOf({ name: 'A@Ref', port: 7000, addresses: [], referer: { address: '192.168.1.74' }, txt: {} })?.host,
            '192.168.1.74',
        );
        assert.equal(displayName('AABB@JBL BAR 800'), 'JBL BAR 800');
    });

    it('reads the output table and adds found speakers to it', () => {
        const { outputs, problems } = normalizeOutputs([
            { enabled: true, name: 'Wohnzimmer', device: '0009B0E1218A@Onkyo TX-NR555' },
            { enabled: true, name: '', device: 'AABB@Pioneer VSX-921' },
            { enabled: true, name: 'Wohnzimmer', device: 'X@Y' },
            { enabled: true, name: 'Leer', device: '' },
            { enabled: false, name: 'Aus', device: 'Z@Z' },
        ]);
        assert.deepEqual(outputs, [
            { id: 'wohnzimmer', name: 'Wohnzimmer', device: '0009B0E1218A@Onkyo TX-NR555' },
            { id: 'pioneer_vsx-921', name: 'Pioneer VSX-921', device: 'AABB@Pioneer VSX-921' },
        ]);
        assert.equal(problems.length, 2);
        const { rows, added } = addOutputRows(
            [{ enabled: true, name: 'Onkyo TX-NR555', device: '0009B0E1218A@Onkyo TX-NR555' }],
            [
                { instance: '0009B0E1218A@Onkyo TX-NR555', name: 'Onkyo TX-NR555' },
                { instance: 'CCDD@Onkyo TX-NR555', name: 'Onkyo TX-NR555' },
                { instance: 'AABB@Pioneer VSX-921', name: 'Pioneer VSX-921' },
            ],
        );
        assert.deepEqual(added, ['Onkyo TX-NR555 2', 'Pioneer VSX-921']);
        assert.deepEqual(rows[2], { enabled: true, name: 'Pioneer VSX-921', device: 'AABB@Pioneer VSX-921' });
    });

    it('shows an output as a card with its volume and stop, and marks a speaker that is not found', async () => {
        const found = {
            cfg: { id: 'onkyo', name: 'Onkyo', device: '0009B0E1218A@Onkyo TX-NR555' },
            host: '192.168.1.32',
            port: 5000,
            found: true,
            playing: false,
            model: 'TX-NR555',
        };
        const card = outputCardOf(found, 'airplay-receiver.0');
        assert.equal(card.id, 'outputs.onkyo');
        assert.equal(card.identifier, '192.168.1.32:5000');
        assert.deepEqual(card.status, { connection: 'connected' });
        assert.deepEqual(card.group, { key: 'outputs', name: DM_TEXTS.outputsGroup });
        assert.equal(/** @type {any} */ (card.customInfo).schema.items._speaker.data, 'Onkyo TX-NR555 · TX-NR555');
        const lost = outputCardOf({ ...found, found: false }, 'airplay-receiver.0');
        assert.deepEqual(lost.status, { connection: 'disconnected', warning: DM_TEXTS.notFound });
        assert.equal(lost.identifier, 'Onkyo TX-NR555');

        const written = [];
        const states = { 'airplay-receiver.0.outputs.onkyo.volume': { val: 30, ack: true } };
        const app = {
            namespace: 'airplay-receiver.0',
            log: quiet,
            on() {},
            speakers: () => [],
            outputInfo: () => [found],
            getForeignObjectAsync: async () => ({ common: { min: 0, max: 100 } }),
            getForeignStateAsync: async id => states[id] ?? null,
            setForeignStateAsync: async (id, st) => {
                written.push([id, st]);
                states[id] = st;
            },
        };
        const dm = new AirplayDeviceManagement(/** @type {any} */ (app));
        const cards = [];
        await dm.loadDevices(
            /** @type {any} */ ({ setTotalDevices: n => assert.equal(n, 1), addDevice: c => cards.push(c) }),
        );
        assert.equal((await cards[0].controls[0].getStateHandler()).val, 30);
        await cards[0].controls[0].handler('outputs.onkyo', 'volume', 55);
        await cards[0].actions[0].handler('outputs.onkyo', {});
        assert.deepEqual(written, [
            ['airplay-receiver.0.outputs.onkyo.volume', { val: 55, ack: false }],
            ['airplay-receiver.0.outputs.onkyo.stop', { val: true, ack: false }],
        ]);
    });

    it('instance action "Find AirPlay speakers" adds the ticked ones as outputs', async () => {
        const planned = [];
        const writtenRows = [];
        const app = {
            namespace: 'airplay-receiver.0',
            log: quiet,
            on() {},
            freeOutputDevices: () => [
                { instance: 'A@Onkyo TX-NR555', name: 'Onkyo TX-NR555', host: '192.168.1.32', model: 'TX-NR555' },
                { instance: 'B@Pioneer VSX-921', name: 'Pioneer VSX-921', host: '192.168.1.170', model: '' },
            ],
            planOutputs: instances => {
                planned.push(instances);
                return { rows: [{ name: 'Pioneer VSX-921' }], added: ['Pioneer VSX-921'] };
            },
            writeOutputs: async rows => writtenRows.push(rows),
        };
        const dm = new AirplayDeviceManagement(/** @type {any} */ (app));
        const action = /** @type {any} */ (dm.getInstanceInfo()).actions.find(a => a.id === 'findSpeakers');
        const shown = [];
        const ctx = {
            showForm: async (schema, options) => {
                shown.push(['form', schema, options]);
                return { s1: true };
            },
            showConfirmation: async text => {
                shown.push(['confirm', text]);
                return true;
            },
            showMessage: async text => shown.push(['message', text]),
        };
        await action.handler(ctx);
        assert.equal(shown[0][1].items.s0.label, 'Onkyo TX-NR555 (192.168.1.32, TX-NR555)');
        assert.deepEqual(planned, [['B@Pioneer VSX-921']]);
        assert.match(shown[1][1].en, /^Add as AirPlay outputs: Pioneer VSX-921\./);
        assert.deepEqual(writtenRows, [[{ name: 'Pioneer VSX-921' }]]);

        const none = new AirplayDeviceManagement(/** @type {any} */ ({ ...app, freeOutputDevices: () => [] }));
        const msgs = [];
        await /** @type {any} */ (none.getInstanceInfo()).actions
            .find(a => a.id === 'findSpeakers')
            .handler({ showMessage: async t => msgs.push(t) });
        assert.deepEqual(msgs, [DM_TEXTS.noNewSpeakers]);
    });
});
