import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import { test, expect, openRoom } from './fixture';

declare global {
  interface Window {
    callProbe: {
      connections: Set<RTCPeerConnection>;
      tracks: Set<MediaStreamTrack>;
      displayTracks: Set<MediaStreamTrack>;
    };
  }
}

async function observeMedia(page: Page) {
  await page.evaluate(() => {
    const probe = window.callProbe = { connections: new Set<RTCPeerConnection>(), tracks: new Set<MediaStreamTrack>(), displayTracks: new Set<MediaStreamTrack>() };
    const original = RTCPeerConnection.prototype.getTransceivers;
    RTCPeerConnection.prototype.getTransceivers = function() {
      probe.connections.add(this);
      return original.call(this);
    };
    for (const name of ['getUserMedia', 'getDisplayMedia'] as const) {
      const capture = navigator.mediaDevices[name].bind(navigator.mediaDevices);
      navigator.mediaDevices[name] = async constraints => {
        const stream: MediaStream = await capture(constraints);
        stream.getTracks().forEach(t => probe.tracks.add(t));
        if (name === 'getDisplayMedia') stream.getVideoTracks().forEach(t => probe.displayTracks.add(t));
        return stream;
      };
    }
  });
}

async function receiving(page: Page, kind: 'voice' | 'video') {
  return page.evaluate(async mode => {
    let active = 0;
    for (const pc of window.callProbe.connections) {
      if (pc.connectionState !== 'connected') continue;
      let audio = false, video = false;
      const stats = await pc.getStats();
      stats.forEach(report => {
        if (report.type !== 'inbound-rtp' || !report.bytesReceived) return;
        if (report.kind === 'audio') audio = true;
        if (report.kind === 'video' && report.framesDecoded > 0) video = true;
      });
      if (audio && (mode === 'voice' || video)) active++;
    }
    return active;
  }, kind);
}

async function call(page: Page, button: '语音通话' | '视频通话' | '屏幕共享', names: string[]) {
  await page.getByRole('button', { name: button, exact: true }).click();
  const picker = page.getByRole('dialog', { name: '通话', exact: true });
  for (const name of names) {
    const input = picker.getByRole('checkbox', { name, exact: true });
    await expect(input).toBeEnabled({ timeout: 45_000 });
    await input.check();
  }
  await picker.getByRole('button', { name: '发起' + button, exact: true }).click();
}

async function accept(page: Page) {
  await page.getByRole('dialog', { name: '收到来电' }).getByRole('button', { name: '接听', exact: true }).click();
}
async function released(page: Page) {
  await expect.poll(() => page.evaluate(() =>
    [...window.callProbe.tracks].every(t => t.readyState === 'ended') &&
    [...window.callProbe.connections].every(pc => pc.connectionState === 'closed' || pc.getSenders().every(s => !s.track))), { timeout: 10_000 }).toBe(true);
}

test('voice invitation, refusal, RTP, rebuilt peer connection and hangup', async ({ browser }) => {
  test.setTimeout(120_000);
  const room = randomUUID().replaceAll('-', '');
  const a = await openRoom(browser, room, 'Alfa');
  const b = await openRoom(browser, room, 'Bravo');
  try {
    await Promise.all([a,b].map(observeMedia));
    await call(a, '语音通话', ['Bravo']);
    await expect(b.getByRole('dialog', { name: '收到来电' })).toBeVisible();
    expect(await b.evaluate(() => window.callProbe.tracks.size)).toBe(0);
    await b.getByRole('button', { name: '拒绝', exact:true }).click();
    await released(a);
    await call(a, '语音通话', ['Bravo']); await accept(b);
    for (const p of [a,b]) await expect.poll(() => receiving(p,'voice')).toBe(1);
    // A real closed peer transport forces the room service to negotiate a fresh connection.
    await a.evaluate(() => [...window.callProbe.connections].find(pc => pc.connectionState === 'connected')!.close());
    await expect.poll(() => a.evaluate(() => window.callProbe.connections.size), { timeout:55_000 }).toBeGreaterThan(1);
    for (const p of [a,b]) await expect.poll(() => receiving(p,'voice')).toBe(1);
    await a.getByRole('button', { name:'挂断', exact:true }).click();
    await Promise.all([a,b].map(released));
  } finally { await Promise.all([a,b].map(p => p.context().close())); }
});

test('three- and four-member mesh carries audio and decoded video on every pair', async ({ browser }) => {
  test.setTimeout(150_000);
  const room = randomUUID().replaceAll('-', '');
  const pages: Page[] = [];
  try {
    for (const name of ['Alfa','Bravo','Charlie','Delta']) pages.push(await openRoom(browser, room, name));
    const [a,b,c,d] = pages;
    await Promise.all(pages.map(observeMedia));
    await call(a, '视频通话', ['Bravo','Charlie']); await Promise.all([b,c].map(accept));
    for (const page of [a,b,c]) await expect.poll(() => receiving(page, 'video'), { timeout: 25_000 }).toBe(2);
    await a.getByRole('button', {name:'邀请 Delta',exact:true}).click(); await accept(d);
    for (const page of pages) await expect.poll(() => receiving(page, 'video'), { timeout: 25_000 }).toBe(3);

    await a.getByRole('button', { name: '静音', exact:true }).click();
    await expect(b.locator('.conference-tile').filter({hasText:'Alfa'}).getByLabel('麦克风静音')).toHaveCount(1);
    await a.getByRole('button', { name: '关闭摄像头', exact:true }).click();
    await expect(b.locator('.conference-tile').filter({hasText:'Alfa'}).getByLabel('摄像头关闭')).toHaveCount(1);
    const previousFrames = await b.locator('.conference-tile').filter({hasText:'Alfa'}).locator('video')
      .evaluate((el: HTMLVideoElement) => el.getVideoPlaybackQuality().totalVideoFrames);
    await a.getByRole('button', { name: '开启摄像头', exact:true }).click();
    await expect.poll(async () => b.evaluate(async frames => {
      const tile = [...document.querySelectorAll('.conference-tile')].find(el => el.textContent?.includes('Alfa'))!;
      const player = tile.querySelector('video')!;
      if (player.classList.contains('show-picture') && player.videoWidth > 0 &&
        player.getVideoPlaybackQuality().totalVideoFrames > frames + 1) return 'playing';
      return JSON.stringify({
        media: [player.videoWidth,player.videoHeight,player.currentTime,player.paused,document.visibilityState],
        packets: await Promise.all([...window.callProbe.connections].map(async pc => {
          const out: unknown[] = []; (await pc.getStats()).forEach(r => {
            if (r.kind === 'video' && (r.type === 'inbound-rtp' || r.type === 'outbound-rtp'))
              out.push([r.type,r.framesDecoded ?? r.framesEncoded,r.lastPacketReceivedTimestamp,r.bytesReceived ?? r.bytesSent]);
          }); return out;
        })),
        state: [...tile.querySelectorAll('[aria-label]')].map(el => el.getAttribute('aria-label')),
        render: (player.srcObject as MediaStream | null)?.getVideoTracks().map(t => [t.id, t.readyState,t.muted]),
        receiving: [...window.callProbe.connections].map(pc => pc.getTransceivers().filter(t => t.receiver.track.kind === 'video')
          .map(t => [t.mid, t.currentDirection, t.receiver.track.id, t.receiver.track.muted]))
      });
    }, previousFrames), {timeout:10_000}).toBe('playing');
    await d.getByRole('button', { name: '挂断', exact:true }).click(); await released(d);
    for (const p of [a,b,c]) await expect(p.locator('.conference-tile')).toHaveCount(3);
    await a.getByRole('button', {name:'邀请 Delta',exact:true}).click(); await accept(d);
    await expect.poll(() => receiving(d,'video'), { timeout:25_000 }).toBe(3);
    await d.context().close();
    for (const p of [a,b,c]) await expect(p.locator('.conference-tile')).toHaveCount(3, {timeout:60_000});
    await a.getByRole('button', { name:'结束会议', exact:true }).click();
    await Promise.all([a,b,c].map(released));
  } finally { await Promise.all(pages.map(p => p.context().close())); }
});

test('screen track replaces the camera and is released on stop', async ({ browser }) => {
  test.setTimeout(75_000);
  const room = randomUUID().replaceAll('-', '');
  const pages: Page[] = [];
  try {
    for (const name of ['Alfa','Bravo']) pages.push(await openRoom(browser, room, name));
    const [a,b] = pages;
    await Promise.all(pages.map(observeMedia));
    await call(a, '视频通话', ['Bravo']); await accept(b);
    await expect.poll(() => receiving(b,'video'), { timeout:20_000 }).toBe(1);
    for (const [label, kind] of [['音频输入设备', 'audio'], ['摄像头设备', 'video']] as const) {
      const selector = a.getByRole('combobox', {name:label});
      const options = selector.locator('option');
      await expect.poll(() => options.count()).toBeGreaterThan(1);
      const deviceId = (await options.last().getAttribute('value'))!;
      await selector.selectOption(deviceId);
      await expect.poll(() => a.evaluate(({deviceId,kind}) => [...window.callProbe.connections][0].getSenders()
        .some(s => s.track?.kind === kind && s.track.getSettings().deviceId === deviceId), {deviceId,kind})).toBe(true);
    }
    await b.getByRole('button',{name:'全屏显示 Alfa',exact:true}).click();
    await expect.poll(() => b.evaluate(() => !!document.fullscreenElement)).toBe(true);
    await b.evaluate(() => document.exitFullscreen());
    await b.getByRole('button',{name:'收起',exact:true}).click();
    await expect(b.getByRole('dialog')).toHaveCount(0);
    await b.getByRole('button',{name:'通话中',exact:true}).click();
    await a.getByRole('button',{name:'共享屏幕',exact:true}).click();
    await expect(b.locator('.conference-tile').filter({hasText:'Alfa'}).getByLabel('共享屏幕中')).toHaveCount(1);
    await expect.poll(() => a.evaluate(() => [...window.callProbe.connections][0].getSenders()
      .some(s => !!s.track?.getSettings().displaySurface))).toBe(true);
    await a.getByRole('button',{name:'停止共享',exact:true}).click();
    await expect.poll(() => a.evaluate(() => {
      const display = [...window.callProbe.displayTracks];
      return display.length > 0 && display.every(t => t.readyState === 'ended') &&
        [...window.callProbe.connections][0].getSenders().some(s => s.track?.kind === 'video' && !s.track.getSettings().displaySurface);
    })).toBe(true);
    await a.getByRole('button', { name:'挂断', exact:true }).click();
    await Promise.all(pages.map(released));
  } finally { await Promise.all(pages.map(p => p.context().close())); }
});

