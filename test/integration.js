const path = require('path');
const assert = require('assert/strict');
const { tests } = require('@iobroker/testing');
const { RaopSender, sineFrame } = require('./helpers/raop-sender');
const { buildDmap } = require('../lib/dmap');

const RTSP_PORT = 47123;
const HTTP_PORT = 47124;
const SAT = 'assistant.0.satellites.Gast';
const DUNE = 'dune-hd-remote.0';
const DUNE_RTSP = 47125;

// Run integration tests - See https://github.com/ioBroker/testing for a detailed explanation and further options
tests.integration(path.join(__dirname, '..'), {
    defineAdditionalTests({ suite }) {
        suite('Streaming from a test sender to a fake satellite', getHarness => {
            let harness;

            before(async function () {
                this.timeout(60_000);
                harness = getHarness();
                // the objects ioBroker.assistant creates for a satellite with a media player, and those of
                // ioBroker.dune-hd-remote
                for (const [id, type, role, extra] of [
                    [`${SAT}.controls.player.url`, 'string', 'media.url', {}],
                    [`${SAT}.controls.player.volume`, 'number', 'level.volume', { min: 0, max: 1 }],
                    [`${SAT}.controls.media_title`, 'string', 'text', {}],
                    // a satellite without a display (an Echo Dot): no controls.media_title
                    ['assistant.0.satellites.Dot.controls.speaker.url', 'string', 'media.url', {}],
                    [
                        'assistant.0.satellites.Dot.controls.speaker.volume',
                        'number',
                        'level.volume',
                        { min: 0, max: 1 },
                    ],
                    [`${DUNE}.media.playUrl`, 'string', 'media.url', {}],
                    [`${DUNE}.control.stop`, 'boolean', 'button.stop', {}],
                    [`${DUNE}.control.volume`, 'number', 'level.volume', { min: 0, max: 100, unit: '%' }],
                ]) {
                    await harness.objects.setObjectAsync(id, {
                        type: 'state',
                        common: { name: id, type, role, read: true, write: true, ...extra },
                        native: {},
                    });
                }
                await harness.changeAdapterConfig('airplay-receiver', {
                    native: {
                        // a row of version 0.0.x: converted to the play URL state at the first start
                        receivers: [
                            { enabled: true, name: 'Gast', player: 'Gast.player', format: 'flac', rtspPort: RTSP_PORT },
                            { enabled: true, name: 'Kino', urlState: `${DUNE}.media.playUrl`, rtspPort: DUNE_RTSP },
                            { enabled: true, name: 'Dot', urlState: 'assistant.0.satellites.Dot.controls.speaker.url' },
                        ],
                        port: HTTP_PORT,
                        bind: '127.0.0.1',
                        urlHost: '127.0.0.1',
                        idleStop: 3,
                        // an AirPlay output whose speaker is not in the network
                        outputs: [
                            { enabled: true, name: 'Onkyo', device: '000000000000@Onkyo-Test' },
                            { enabled: true, name: 'JBL', device: '000000000001@JBL-Test' },
                        ],
                        groups: [{ enabled: true, name: 'Erdgeschoss', members: ['Onkyo', 'JBL'] }],
                    },
                });
                await harness.startAdapterAndWait(true);
            });

            after(async function () {
                this.timeout(30_000);
                if (!harness) {
                    return;
                }
                const stopped = harness.stopAdapter();
                // js-controller 8 (dev builds from 2026-11-22) obeys sigKill only from the controller of its own host,
                // @iobroker/testing 6.3.2 sends it from system.host.testing: send it once more from the instance's host
                const host = (await harness.objects.getObjectAsync('system.adapter.airplay-receiver.0'))?.common?.host;
                if (host && harness.isAdapterRunning()) {
                    await harness.states.setStateAsync('system.adapter.airplay-receiver.0.sigKill', {
                        val: -1,
                        ack: false,
                        from: `system.host.${host}`,
                    });
                }
                await stopped;
            });

            const state = async id => (await harness.states.getStateAsync(id))?.val;
            const waitFor = async (id, test, ms = 10_000) => {
                let val;
                for (let i = 0; i < ms / 100; i++) {
                    val = await state(id);
                    if (test(val)) {
                        return val;
                    }
                    await new Promise(r => setTimeout(r, 100));
                }
                assert.fail(`${id} = ${JSON.stringify(val)}`);
            };

            it('announces the speaker and creates its states', async function () {
                this.timeout(20_000);
                await waitFor('airplay-receiver.0.info.connection', v => v === true);
                assert.equal(await state('airplay-receiver.0.receivers.gast.connected'), false);
                assert.equal(await state('airplay-receiver.0.receivers.kino.connected'), false);
                const obj = await harness.objects.getObjectAsync('system.adapter.airplay-receiver.0');
                assert.deepEqual(obj?.native.receivers[0], {
                    enabled: true,
                    name: 'Gast',
                    rtspPort: RTSP_PORT,
                    urlState: `${SAT}.controls.player.url`,
                    stream: 'auto',
                });
            });

            it('answers "help" through js-controller (supportedMessages keeps the message box on)', async function () {
                this.timeout(15_000);
                const answer = await new Promise((resolve, reject) => {
                    const timer = setTimeout(() => reject(new Error('no answer to "help"')), 10_000);
                    harness.sendTo('airplay-receiver.0', 'help', {}, resp => {
                        clearTimeout(timer);
                        resolve(resp);
                    });
                });
                assert.equal(typeof answer?.help, 'string');
                assert.match(answer.help, /AirPlay/);
                assert.deepEqual(answer.commands, [{ command: 'help', write: false }]);
            });

            it('creates the states of an AirPlay output and refuses a URL while its speaker is not found', async function () {
                this.timeout(20_000);
                const url = await harness.objects.getObjectAsync('airplay-receiver.0.outputs.onkyo.url');
                assert.equal(url?.common?.role, 'media.url');
                assert.equal(url?.common?.write, true);
                const volume = await harness.objects.getObjectAsync('airplay-receiver.0.outputs.onkyo.volume');
                assert.deepEqual(
                    [volume?.common?.role, volume?.common?.min, volume?.common?.max],
                    ['level.volume', 0, 100],
                );
                assert.equal(await state('airplay-receiver.0.outputs.onkyo.volume'), 50);
                await harness.states.setStateAsync('airplay-receiver.0.outputs.onkyo.url', {
                    val: 'http://127.0.0.1:1/none.mp3',
                    ack: false,
                });
                // the URL is taken (ack) and given back empty, nothing plays
                const deadline = Date.now() + 10_000;
                let st;
                do {
                    await new Promise(r => setTimeout(r, 200));
                    st = await harness.states.getStateAsync('airplay-receiver.0.outputs.onkyo.url');
                } while (!(st?.ack && st.val === '') && Date.now() < deadline);
                assert.deepEqual([st?.val, st?.ack], ['', true]);
                assert.equal(await state('airplay-receiver.0.outputs.onkyo.playing'), false);
                await harness.states.setStateAsync('airplay-receiver.0.outputs.onkyo.volume', { val: 72, ack: false });
                assert.equal(await waitFor('airplay-receiver.0.outputs.onkyo.volume', v => v === 72), 72);

                // a group gets the same states; without any of its speakers in the network it refuses a URL too
                const group = await harness.objects.getObjectAsync('airplay-receiver.0.outputs.erdgeschoss');
                assert.equal(group?.common?.desc, 'Onkyo + JBL');
                const gurl = await harness.objects.getObjectAsync('airplay-receiver.0.outputs.erdgeschoss.url');
                assert.equal(gurl?.common?.role, 'media.url');
                await harness.states.setStateAsync('airplay-receiver.0.outputs.erdgeschoss.url', {
                    val: 'http://127.0.0.1:1/none.mp3',
                    ack: false,
                });
                const until = Date.now() + 10_000;
                let gs;
                do {
                    await new Promise(r => setTimeout(r, 200));
                    gs = await harness.states.getStateAsync('airplay-receiver.0.outputs.erdgeschoss.url');
                } while (!(gs?.ack && gs.val === '') && Date.now() < until);
                assert.deepEqual([gs?.val, gs?.ack], ['', true]);
            });

            it('answers the Device Manager (dm:instanceInfo, dm:deviceDetails) and still answers "help"', async function () {
                this.timeout(20_000);
                const ask = (command, message) =>
                    new Promise((resolve, reject) => {
                        const timer = setTimeout(() => reject(new Error(`no answer to ${command}`)), 10_000);
                        harness.sendTo('airplay-receiver.0', command, message, resp => {
                            clearTimeout(timer);
                            resolve(resp);
                        });
                    });
                const info = await ask('dm:instanceInfo', {});
                assert.ok(info.apiVersion);
                assert.deepEqual(
                    info.actions.map(a => a.id),
                    ['findPlayers', 'findSpeakers'],
                );
                const details = await ask('dm:deviceDetails', 'receivers.kino');
                assert.equal(details.id, 'receivers.kino');
                assert.equal(details.schema.items._name.data, 'Kino');
                assert.equal(details.schema.items._target.data, `${DUNE}.media.playUrl`);
                assert.equal(details.schema.items._port.data, DUNE_RTSP);
                // a satellite without a display: the preset title state does not exist, so the speaker has none
                const dot = await ask('dm:deviceDetails', 'receivers.dot');
                assert.equal(dot.schema.items._titleState.data.en, 'none');
                assert.equal(dot.schema.items._volumeState.data, 'assistant.0.satellites.Dot.controls.speaker.volume');
                // dm:* is left to dm-utils: the own message handler does not answer "Unknown command" for it
                assert.equal(typeof (await ask('help', {})).help, 'string');
            });

            it('plays a stream on the satellite, with volume and title, and stops it', async function () {
                this.timeout(60_000);
                const sender = new RaopSender({ port: RTSP_PORT, drop: seq => seq % 50 === 7 });
                try {
                    // the display still shows the radio station that played before
                    await harness.states.setStateAsync(`${SAT}.controls.media_title`, { val: 'SWR3', ack: true });
                    await sender.connect();
                    await sender.start();
                    // before the sender names the track, the display shows where the music comes from
                    await waitFor(`${SAT}.controls.media_title`, v => v === 'AirPlay – Test iPhone');
                    await sender.volume(-15);
                    await sender.metadata(
                        buildDmap([
                            [
                                'mlit',
                                buildDmap([
                                    ['minm', 'Song'],
                                    ['asar', 'Band'],
                                ]),
                            ],
                        ]),
                    );
                    for (let i = 0; i < 100; i += 5) {
                        for (let k = i; k < i + 5; k++) {
                            sender.send(k, sineFrame(k));
                        }
                        await new Promise(r => setTimeout(r, 40));
                    }
                    const url = await waitFor(
                        `${SAT}.controls.player.url`,
                        v => typeof v === 'string' && v.startsWith('http'),
                    );
                    assert.equal(url, `http://127.0.0.1:${HTTP_PORT}/gast.flac`);
                    assert.equal(await waitFor(`${SAT}.controls.player.volume`, v => v === 0.5), 0.5);
                    assert.equal(await waitFor(`${SAT}.controls.media_title`, v => v === 'Band – Song'), 'Band – Song');
                    await waitFor('airplay-receiver.0.receivers.gast.client', v => v === 'Test iPhone');
                    await waitFor('airplay-receiver.0.receivers.gast.playing', v => v === true);

                    // the satellite fetches the stream
                    const res = await fetch(url);
                    assert.equal(res.headers.get('content-type'), 'audio/flac');
                    const reader = res.body?.getReader();
                    const first = await reader?.read();
                    assert.equal(
                        Buffer.from(first?.value || [])
                            .subarray(0, 4)
                            .toString(),
                        'fLaC',
                    );
                    // the firmware may have replaced the text while it opened the stream: it is written again
                    await harness.states.setStateAsync(`${SAT}.controls.media_title`, { val: 'SWR3', ack: true });
                    await waitFor(`${SAT}.controls.media_title`, v => v === 'Band – Song', 5000);
                    await reader?.cancel();

                    await sender.teardown();
                    await waitFor(`${SAT}.controls.player.url`, v => v === 'stop');
                    await waitFor('airplay-receiver.0.receivers.gast.connected', v => v === false);
                } finally {
                    sender.close();
                }
            });

            it('plays MP3 on a Dune HD, scales the volume, keeps a pause open and then presses stop', async function () {
                this.timeout(60_000);
                await harness.states.setStateAsync(`${DUNE}.control.stop`, { val: false, ack: true });
                const sender = new RaopSender({ port: DUNE_RTSP });
                try {
                    await sender.connect();
                    await sender.start();
                    await sender.volume(-15);
                    for (let i = 0; i < 60; i += 5) {
                        for (let k = i; k < i + 5; k++) {
                            sender.send(k, sineFrame(k));
                        }
                        await new Promise(r => setTimeout(r, 40));
                    }
                    const url = await waitFor(
                        `${DUNE}.media.playUrl`,
                        v => typeof v === 'string' && v.startsWith('http'),
                    );
                    assert.equal(url, `http://127.0.0.1:${HTTP_PORT}/kino.mp3`);
                    // 0 … 100 % like the volume state of the Dune
                    assert.equal(await waitFor(`${DUNE}.control.volume`, v => v === 50), 50);

                    const res = await fetch(url);
                    assert.equal(res.headers.get('content-type'), 'audio/mpeg');
                    const reader = res.body?.getReader();
                    const head = Buffer.from((await reader?.read())?.value || []);
                    // ID3 tag or an MPEG frame sync
                    assert.ok(
                        head.subarray(0, 3).toString() === 'ID3' || (head[0] === 0xff && (head[1] & 0xe0) === 0xe0),
                    );

                    // the sender pauses: silence keeps the stream open, nothing is stopped before the pause time (3 s)
                    await new Promise(r => setTimeout(r, 1500));
                    assert.equal(await state(`${DUNE}.control.stop`), false);
                    assert.ok(((await reader?.read())?.value?.length || 0) > 0, 'no data during the pause');
                    await waitFor(`${DUNE}.control.stop`, v => v === true, 8000);
                    // written at the same moment as the stop of the player, the order is open
                    await waitFor('airplay-receiver.0.receivers.kino.playing', v => v === false);
                    await reader?.cancel().catch(() => undefined);
                    await sender.teardown();
                } finally {
                    sender.close();
                }
            });
        });
    },
});
