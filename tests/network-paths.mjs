/**
 * Native ICE test over an in-process signaling bridge. Run with node --test tests/network-paths.mjs.
 * Set TEST_TURN_URL, TEST_TURN_USERNAME and TEST_TURN_PASSWORD to also verify a real relay.
 * TEST_SECOND_BROWSER=firefox exercises interoperability; install with npx playwright install firefox.
 * TEST_FAKE_MIC=1 grants a synthetic microphone to see what ICE reports after device consent.
 * CHROME_PATH overrides the Chromium executable.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chromium, firefox } from 'playwright';
import { build } from 'vite';

const windowsChrome = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const chrome = process.env.CHROME_PATH || (existsSync(windowsChrome) ? windowsChrome : undefined);
const fakeMic = process.env.TEST_FAKE_MIC === '1';
const turn = process.env.TEST_TURN_URL && {
  urls: process.env.TEST_TURN_URL,
  username: process.env.TEST_TURN_USERNAME,
  credential: process.env.TEST_TURN_PASSWORD
};
let bundle;
const browsers = [];
before(async () => {
  const result = await build({ configFile: false, logLevel: 'error', build: {
    write: false, minify: false, target: 'es2022',
    lib: { entry: 'services/peerManager.ts', formats: ['iife'], name: 'rtc' }
  } });
  bundle = (Array.isArray(result) ? result[0] : result).output.find(file => file.type === 'chunk').code;
  const launchOptions = { executablePath: chrome, args: fakeMic ? ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] : [] };
  browsers.push(await chromium.launch(launchOptions));
  browsers.push(process.env.TEST_SECOND_BROWSER === 'firefox' ? await firefox.launch({
    firefoxUserPrefs: { 'media.navigator.streams.fake': fakeMic }
  }) : await chromium.launch(launchOptions));
});
after(async () => { await Promise.all(browsers.map(browser => browser.close())); });

async function endpoints(t, count, iceServers, relayOnly = false) {
  const contexts = [];
  const pages = [];
  t.after(async () => { await Promise.all(contexts.map(c => c.close())); });
  for (let i = 0; i < count; i++) {
    const ctx = await browsers[i % browsers.length].newContext({ permissions: fakeMic ? ['microphone'] : [] });
    contexts.push(ctx);
    const page = await ctx.newPage();
    pages.push(page);
    await page.route('https://mesh.test/', route => route.fulfill({ contentType: 'text/html', body: '<title>ICE test</title>' }));
    await page.goto('https://mesh.test/');
    if (fakeMic) await page.evaluate(async () => {
      const stream = await navigator.mediaDevices.getUserMedia({audio:true});
      for (const track of stream.getTracks()) track.stop();
    });
    await page.addScriptTag({ content: bundle });
    await page.exposeFunction('testSignal', (id, wire) => {
      const dest = pages[Number(id.slice(1))];
      return dest?.evaluate(w => window.manager.receiveSignal(w), wire).catch(() => {});
    });
    await page.evaluate(({ i, iceServers, relayOnly }) => {
      if (relayOnly) {
        // Isolate relay behavior from the host's real direct route. Every connection and statistic is native.
        window.RTCPeerConnection = class extends RTCPeerConnection {
          constructor(config) { super({ ...config, iceTransportPolicy: 'relay' }); }
        };
      }
      window.packets = [];
      window.binarySize = 0;
      window.snapshot = [];
      window.manager = new window.rtc.PeerManager({
        roomId: 'paths', localId: 'p' + i, sessionId: 's' + i, iceServers,
        sendSignal: (id, w) => window.testSignal(id, w),
        onPeers: peers => { window.snapshot = peers; },
        onPacket: (id, packet) => window.packets.push([id, packet]),
        onBinary: (_, buffer) => { window.binarySize += buffer.byteLength; }
      });
    }, { i, iceServers, relayOnly });
  }
  return pages;
}

async function introduce(pages, i, j) {
  await pages[i].evaluate(j => window.manager.observePeer('p' + j, 's' + j), j);
  await pages[j].evaluate(i => window.manager.observePeer('p' + i, 's' + i), i);
}

function connected(pages, count) {
  return Promise.all(pages.map(p => p.waitForFunction(n => window.snapshot.length === n && window.snapshot.every(p => p.open), count, { timeout: 40_000 })));
}

async function exchange(pages) {
  await pages[0].evaluate(async () => {
    if (!window.manager.send('p1', { text: 'hello' })) throw Error('packet send failed');
    await window.manager.sendBinary('p1', new Uint8Array([1,2,3,4]).buffer);
  });
  await pages[1].waitForFunction(() => window.packets.some(([id, m]) => id === 'p0' && m.text === 'hello') && window.binarySize === 4);
  assert.equal(await pages[1].evaluate(() => window.manager.send('p0', { ack: true })), true);
  await pages[0].waitForFunction(() => window.packets.some(([id, m]) => id === 'p1' && m.ack));
}

test('2/3/4 native peers discover a direct path with unreachable STUN, transfer data, and cleanly depart', async t => {
  const pages = await endpoints(t, 4, [{ urls: 'stun:127.0.0.1:53479' }]);
  for (let i = 1; i < pages.length; i++) {
    for (let j = 0; j < i; j++) await introduce(pages, i, j);
    await connected(pages.slice(0, i + 1), i);
  }
  await exchange(pages);
  for (const page of pages) {
    await page.waitForFunction(() => window.snapshot.every(p => p.state.includes('Direct') || p.detail.includes('已直连')));
  }
  t.diagnostic(JSON.stringify(await pages[0].evaluate(() => window.snapshot.map(({ state, detail, protocol }) => ({ state, detail, protocol })))));
  await pages[3].evaluate(() => window.manager.close());
  await connected(pages.slice(0, 3), 2);
});

test('same-session reappearance, simultaneous negotiation and live ICE setting changes', async t => {
  const pages = await endpoints(t, 2, []);
  await introduce(pages, 0, 1);
  await connected(pages, 1);
  for (const removed of [[0], [1], [0, 1]]) {
    for (const i of removed) await pages[i].evaluate(j => window.manager.removePeer('p'+j, 's'+j), 1-i);
    for (const i of removed) await pages[i].evaluate(j => window.manager.observePeer('p'+j, 's'+j), 1-i);
    await connected(pages, 1);
  }
  await Promise.all(pages.map((page,i) => page.evaluate(j => {
    window.testCanvas = document.createElement('canvas');
    window.testVideo = window.testCanvas.captureStream(5).getVideoTracks()[0];
    window.manager.getConnection('p'+j).addTrack(window.testVideo);
  },1-i)));
  await Promise.all(pages.map((page, i) => page.waitForFunction(j =>
    window.manager.getConnection('p'+j).getTransceivers().some(t => t.currentDirection === 'sendrecv'), 1-i)));
  await pages[0].evaluate(() => {
    const pc = window.manager.getConnection('p1');
    window.previousPc = pc;
    window.previousUfrag = pc.localDescription.sdp.match(/^a=ice-ufrag:(.+)$/m)[1];
    window.manager.updateIceServers([{urls:'stun:127.0.0.1:53479'}]);
  });
  await pages[0].waitForFunction(() => {
    const pc = window.manager.getConnection('p1');
    return pc === window.previousPc && pc.signalingState === 'stable' &&
      pc.localDescription.sdp.match(/^a=ice-ufrag:(.+)$/m)[1] !== window.previousUfrag &&
      pc.getSenders().some(sender => sender.track === window.testVideo);
  });
  await exchange(pages);
  await Promise.all(pages.map(page => page.evaluate(() => window.testVideo.stop())));
});

test('real TURN path is classified from selected candidates and carries traffic', { skip: !turn }, async t => {
  const pages = await endpoints(t, 2, [turn], true);
  await introduce(pages, 0, 1);
  await connected(pages, 1);
  await exchange(pages);
  await Promise.all(pages.map(page => page.waitForFunction(() => window.snapshot[0]?.state === 'TURN Relay')));
  t.diagnostic(JSON.stringify(await pages[0].evaluate(() => window.snapshot.map(({ state, detail, protocol }) => ({ state, detail, protocol })))));
});

test('relay-only network without TURN reaches Failed and can recover with new settings', {timeout:205000}, async t => {
  const pages = await endpoints(t, 2, [], true);
  await introduce(pages, 0, 1);
  await pages[0].waitForFunction(() => window.snapshot[0]?.state === 'Failed', null, {timeout:140000});
  for (let i = 0; i < 2; i++) {
    assert.equal(await pages[i].evaluate(j => window.manager.send('p'+j, {test:true}), 1-i), false);
  }
  if (turn) {
    await Promise.all(pages.map((page, i) => page.evaluate(({ j, turn }) => {
      window.failedConnection = window.manager.getConnection('p'+j);
      window.manager.updateIceServers([turn]);
    }, { j: 1-i, turn })));
    await connected(pages, 1);
    await exchange(pages);
    for (let i = 0; i < 2; i++) {
      await pages[i].waitForFunction(() => window.snapshot[0]?.state === 'TURN Relay');
      assert.equal(await pages[i].evaluate(j => window.failedConnection === window.manager.getConnection('p'+j), 1-i), true);
    }
  }
});

