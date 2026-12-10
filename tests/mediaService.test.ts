import test from 'node:test';
import assert from 'node:assert/strict';
import { MediaService } from '../services/mediaService.ts';

class Track extends EventTarget {
  enabled = true;
  muted = false;
  readyState = 'live';
  onended?: () => void;
  constructor(readonly kind: string) { super(); }
  stop() { this.readyState = 'ended'; }
  end() { this.stop(); this.onended?.(); this.dispatchEvent(new Event('ended')); }
}
class Stream extends EventTarget {
  constructor(private tracks: Track[] = []) { super(); }
  getTracks() { return this.tracks.slice(); }
  getAudioTracks() { return this.tracks.filter(t => t.kind === 'audio'); }
  getVideoTracks() { return this.tracks.filter(t => t.kind === 'video'); }
  addTrack(t: Track) { this.tracks.push(t); }
  removeTrack(t: Track) { this.tracks = this.tracks.filter(track => track !== t); }
}
Object.defineProperty(globalThis, 'MediaStream', { value: Stream, configurable: true });

class Connection extends EventTarget {
  signalingState = 'stable';
  counterpart?: Connection;
  readonly slots: ReturnType<Connection['slot']>[] = [];
  private slot(kind: string, track: Track | null) {
    const receiverTrack = new Track(kind); receiverTrack.muted = true;
    return { direction: 'sendrecv', receiver: { track: receiverTrack },
      sender: { track, async replaceTrack(value: Track | null) { this.track = value; } } };
  }
  get senders() { return this.slots.map(tx => tx.sender); }
  getTransceivers() { return this.slots; }
  addTransceiver(track: Track | string) {
    const kind = typeof track === 'string' ? track : track.kind;
    const slot = this.slot(kind, typeof track === 'string' ? null : track);
    this.slots.push(slot);
    this.counterpart!.slots.push(this.slot(kind, null));
    queueMicrotask(() => this.counterpart!.dispatchEvent(new Event('signalingstatechange')));
    return slot;
  }
  removeTrack(sender: typeof this.senders[number]) { sender.track = null; }
}

class Devices {
  tracks: Track[] = [];
  inputs = 0;
  displays = 0;
  stream(audio: boolean, video: boolean) {
    const items = [...(audio ? [new Track('audio')] : []), ...(video ? [new Track('video')] : [])];
    this.tracks.push(...items); return new Stream(items);
  }
  async getUserMedia(c: MediaStreamConstraints) { this.inputs++; return this.stream(!!c.audio, !!c.video); }
  async getDisplayMedia() { this.displays++; return this.stream(false, true); }
}

function mesh(names = ['A', 'B', 'C', 'D', 'E']) {
  const clients = new Map<string, MediaService>();
  const devices = new Map<string, Devices>();
  const pcs = new Map<string, Connection>();
  const packets: { from: string; to: string; body: object }[] = [];
  for (const name of names) {
    const input = new Devices();
    devices.set(name, input);
    clients.set(name, new MediaService(name, {
      send: (peer, body) => {
        if (!pcs.has(name + peer)) return false;
        packets.push({ from: name, to: peer, body }); return true;
      },
      getConnection: peer => pcs.get(name + peer) as unknown as RTCPeerConnection,
    }, () => input as unknown as MediaDevices));
  }
  const connect = (a: string, b: string) => {
    const left = new Connection(), right = new Connection();
    left.counterpart = right; right.counterpart = left;
    pcs.set(a + b, left); pcs.set(b + a, right);
    clients.get(a)!.onOpen(b); clients.get(b)!.onOpen(a);
  };
  const disconnect = (a: string, b: string) => {
    pcs.delete(a+b); pcs.delete(b+a); clients.get(a)!.onClose(b); clients.get(b)!.onClose(a);
  };
  for (let i=0; i<names.length; i++) for (const b of names.slice(i+1)) connect(names[i], b);
  const flush = async () => {
    let limit = 1000;
    while (packets.length) {
      assert.ok(--limit > 0, 'control messages converge');
      const p = packets.shift()!;
      if (pcs.has(p.from + p.to)) clients.get(p.to)!.receive(p.from, p.body);
    }
    await new Promise<void>(resolve => setImmediate(resolve));
  };
  return { client: (id: string) => clients.get(id)!, input: (id: string) => devices.get(id)!, pcs, connect, disconnect,
    flush, cleanup: () => clients.forEach(c => c.dispose()) };
}

test('voice invitation requires consent, supports decline and enables no remote devices', async t => {
  const m = mesh(['A','B']); t.after(m.cleanup);
  const a = m.client('A'), b = m.client('B');
  await a.start(['B'], 'voice'); await m.flush();
  assert.equal(b.getSnapshot().incoming?.host, 'A');
  assert.equal(m.input('B').inputs, 0);
  assert.equal(m.pcs.get('AB')!.senders.length, 0);
  b.decline(); await m.flush();
  assert.equal(a.getSnapshot().mode, null);
  assert.ok(m.input('A').tracks.every(track => track.readyState === 'ended'));
});

test('a five-person video mesh accepts a further member and survives rejoin and departure', async t => {
  const names = ['A','B','C','D','E','F'];
  const m = mesh(names); t.after(m.cleanup);
  const a = m.client('A');
  const initialGuests = names.slice(1,5);
  await a.start(initialGuests, 'video'); await m.flush();
  await Promise.all(initialGuests.map(id => m.client(id).accept())); await m.flush();
  for (const id of ['A', ...initialGuests]) assert.equal(m.client(id).getSnapshot().members.filter(p => p.ready).length, 4);
  a.invite('F'); await m.flush();
  assert.equal(m.client('F').getSnapshot().incoming?.host, 'A');
  await m.client('F').accept(); await m.flush();

  for (const id of names) {
    assert.equal(m.client(id).getSnapshot().members.filter(p => p.ready).length, names.length - 1);
    for (const peer of names.filter(v => v !== id)) {
      assert.deepEqual(m.pcs.get(id+peer)!.senders.map(item => item.track?.kind).sort(), ['audio','video']);
    }
  }

  a.toggleMic(); await m.flush();
  assert.equal(m.client('B').getSnapshot().members.find(b => b.id === 'A')!.flags.mic, false);
  const firstCamera = m.input('A').tracks[1];
  await a.toggleScreen(); await m.flush();
  assert.equal(firstCamera.enabled, false);
  assert.equal(m.pcs.get('AB')!.senders[1].track, m.input('A').tracks.at(-1));
  m.input('A').tracks.at(-1)!.end(); await m.flush();
  assert.equal(firstCamera.enabled, true);
  assert.equal(m.pcs.get('AB')!.senders[1].track, firstCamera);
  a.toggleCamera(); await m.flush();
  assert.equal(firstCamera.readyState, 'ended');
  assert.equal(m.pcs.get('AC')!.senders[1].track, null);
  await a.selectDevice('video'); await a.selectDevice('audio', 'mic2'); await m.flush();
  assert.ok(m.pcs.get('AB')!.senders[1].track);
  assert.equal(a.getSnapshot().flags.mic, false);

  m.disconnect('A','B'); await m.flush();
  assert.equal(a.getSnapshot().members.find(p => p.id === 'B')!.ready, false);
  m.connect('A','B'); await m.flush();
  assert.equal(a.getSnapshot().members.find(p => p.id === 'B')!.ready, true);
  assert.equal(m.pcs.get('AB')!.senders.filter(item => item.track).length, 2);

  m.client('D').hangup(); await m.flush();
  for (const id of names.filter(id => id !== 'D')) assert.equal(m.client(id).getSnapshot().members.length, names.length - 2);
  assert.ok(m.input('D').tracks.every(track => track.readyState === 'ended'));
  a.hangup(); await m.flush();
  for (const id of names) {
    assert.equal(m.client(id).getSnapshot().mode, null);
    assert.ok(m.input(id).tracks.every(track => track.readyState === 'ended'));
  }
  assert.ok([...m.pcs.values()].every(pc => pc.signalingState === 'stable' && pc.senders.every(s => s.track === null)));
});

test('stale call ids and uninvited peers cannot enable media, change roster or end an active call', async t => {
  const m = mesh(['A','B','C']); t.after(m.cleanup);
  const a = m.client('A'), b = m.client('B');
  await a.start(['B'], 'voice'); await m.flush();
  const callId = b.getSnapshot().incoming!.id;
  await b.accept(); await m.flush();
  const ready = { type: 'call:ready', callId, mic:true, camera:false, screen:false };
  a.receive('C', ready); b.receive('C', ready); b.receive('C', {type:'call:roster',callId,members:['A','B','C'],revision:99});
  b.receive('A', {type:'call:roster',callId,members:['A','B','C'],revision:0});
  b.receive('A', {type:'call:roster',callId,members:['A','B','C','C'],revision:99});
  b.receive('C', {type:'call:end',callId}); b.receive('A', {type:'call:end', callId:'previous'});
  assert.equal(b.getSnapshot().mode, 'voice'); assert.deepEqual(b.getSnapshot().members.map(m => m.id), ['A']);
  assert.equal(m.pcs.get('AC')!.senders.length, 0); assert.equal(m.pcs.get('BC')!.senders.length, 0);
});

test('cancelling a screen invitation while microphone permission is pending releases every acquired track', async t => {
  const m = mesh(['A','B']); t.after(m.cleanup);
  const a = m.client('A'), dev = m.input('A');
  let release!: (s: Stream) => void;
  dev.getUserMedia = () => new Promise<Stream>(resolve => { release = resolve; });
  const starting = a.start(['B'], 'screen');
  await Promise.resolve(); assert.equal(dev.tracks[0].readyState, 'live');
  a.hangup(); assert.equal(dev.tracks[0].readyState, 'ended');
  release(dev.stream(true, false)); await starting; await m.flush();
  assert.ok(dev.tracks.every(t => t.readyState === 'ended'));
  assert.equal(m.client('B').getSnapshot().incoming, null);
});

test('permission denial on camera leaves no ringing invites or live tracks', async t => {
  const m = mesh(['A','B']); t.after(m.cleanup);
  m.input('A').getUserMedia = async () => { throw new DOMException('denied','NotAllowedError'); };
  await m.client('A').start(['B'], 'video'); await m.flush();
  assert.equal(m.client('A').getSnapshot().mode, null); assert.equal(m.client('A').getSnapshot().capturing, false);
  assert.match(m.client('A').getSnapshot().notice, /权限/); assert.equal(m.client('B').getSnapshot().incoming, null);
});

test('concurrent device replacement after hangup cannot restart capture', async t => {
  const m = mesh(['A','B']); t.after(m.cleanup);
  const a = m.client('A');
  await a.start(['B'], 'voice'); await m.flush(); await m.client('B').accept(); await m.flush();
  let release!: (s: Stream) => void;
  m.input('A').getUserMedia = () => new Promise<Stream>(resolve => { release = resolve; });
  const switchDevice = a.selectDevice('video', 'new');
  a.hangup(); release(m.input('A').stream(false, true)); await switchDevice; await m.flush();
  assert.ok(m.input('A').tracks.every(t => t.readyState === 'ended')); assert.equal(a.getSnapshot().mode, null);
});

test('muted transceivers from glare do not hide an existing active video receiver', async t => {
  const m = mesh(['A','B']); t.after(m.cleanup);
  const b = m.client('B');
  await m.client('A').start(['B'], 'video'); await m.flush(); await b.accept(); await m.flush();
  const active = new Track('video'), alternative = new Track('video');
  alternative.muted = true;
  const trackEvent = (track: Track) => ({ track, target: m.pcs.get('BA') } as unknown as RTCTrackEvent);
  b.onTrack('A', trackEvent(active)); b.onTrack('A', trackEvent(alternative));
  const stream = b.getSnapshot().members[0].stream!;
  assert.equal(stream.getVideoTracks()[0], active);
  alternative.muted = false; alternative.dispatchEvent(new Event('unmute'));
  assert.equal(stream.getVideoTracks()[0], alternative);
  alternative.end(); assert.equal(stream.getVideoTracks()[0], active);
});

for (const mode of ['voice', 'screen'] as const) {
  test(`five participants can join a ${mode} call with microphone-only guests`, async t => {
    const guests = ['B','C','D','E'];
    const m = mesh(['A', ...guests]); t.after(m.cleanup);
    await m.client('A').start(guests, mode); await m.flush();
    await Promise.all(guests.map(id => m.client(id).accept())); await m.flush();
    const sharing = mode === 'screen';
    assert.equal(m.input('A').displays, Number(sharing));
    for (const id of guests) {
      const state = m.client(id).getSnapshot();
      assert.equal(state.members.filter(member => member.ready).length, guests.length);
      assert.equal(state.members.find(member => member.id === 'A')?.flags.screen, sharing);
      assert.equal(m.input(id).displays, 0);
      assert.deepEqual(m.input(id).tracks.map(track => track.kind), ['audio']);
    }
  });
}

