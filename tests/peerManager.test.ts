import test from 'node:test';
import assert from 'node:assert/strict';
import { selectedRoute, PeerManager, type PeerSnapshot } from '../services/peerManager.ts';

function stats(...rows: any[]): RTCStatsReport {
  return new Map(rows.map(r => [r.id, r])) as unknown as RTCStatsReport;
}
test('route reads the selected pair only, redacts addresses, and never labels relay as direct', () => {
  const transport = { id: 't', type: 'transport', selectedCandidatePairId: 'p' };
  const pair = { id: 'p', type: 'candidate-pair', localCandidateId: 'l', remoteCandidateId: 'r' };
  const local = { id: 'l', candidateType: 'host', address: '2001:db8::1', protocol: 'udp' };
  const remote = { id: 'r', candidateType: 'srflx', address: '2001:db8::2' };
  const route = (...parts: any[]) => selectedRoute(stats(...parts));
  assert.deepEqual(route(transport,pair,local,remote), { state: 'IPv6 P2P Direct', protocol: 'UDP', detail: '' });
  assert.equal(route(transport,pair,local,{ ...remote, candidateType: 'relay' }).state, 'TURN Relay');
  assert.equal(route({ ...pair, selected: true },{ ...local, address: '192.0.2.1' },{ ...remote, address: '192.0.2.2' }).state, 'IPv4 P2P Direct');
  assert.equal(route({ ...pair, nominated: true, state: 'succeeded' },local,remote).state, 'Connected');
  assert.equal(route(transport,pair,{...local,address:'abc.local'}, {...remote,address:''}).state, 'Connected');
});

class FakeConnection {
  signalingState = 'stable';
  connectionState = 'new';
  iceConnectionState = 'new';
  onsignalingstatechange?: () => void;
  oniceconnectionstatechange?: () => void;
  onnegotiationneeded?: () => void;
  remoteDescription?: RTCSessionDescriptionInit;
  localDescription?: RTCSessionDescriptionInit;
  candidates: RTCIceCandidateInit[] = [];
  descriptions: RTCSessionDescriptionInit[] = [];
  closed = false;
  close() { this.closed = true; }
  createDataChannel() { return { readyState:'connecting', close() {} }; }
  getSenders() { return []; }
  async setRemoteDescription(value: RTCSessionDescriptionInit) {
    this.descriptions.push(value);
    this.remoteDescription = value;
    this.signalingState = value.type === 'offer' ? 'have-remote-offer' : 'stable';
  }
  async setLocalDescription() {
    this.localDescription = { type: this.signalingState === 'have-remote-offer' ? 'answer' : 'offer', sdp: 'v=0\r\n' };
    this.signalingState = this.localDescription.type === 'answer' ? 'stable' : 'have-local-offer';
  }
  async addIceCandidate(value: RTCIceCandidateInit) { this.candidates.push(value); }
}

test('each discovered room member gets a connection in a large mesh', t => {
  const previous = globalThis.RTCPeerConnection;
  globalThis.RTCPeerConnection = FakeConnection as unknown as typeof RTCPeerConnection;
  t.after(() => { globalThis.RTCPeerConnection = previous; });
  const manager = new PeerManager({ roomId:'room', localId:'host', sessionId:'host-session', iceServers:[], sendSignal() {} });
  t.after(() => manager.close());
  const peerIds = Array.from({length:65}, (_,i) => 'member-' + i);
  for (const id of peerIds) manager.observePeer(id, id + '-session');
  const connections = peerIds.map(id => manager.getConnection(id));
  assert.ok(connections.every(pc => pc instanceof FakeConnection));
  assert.equal(new Set(connections).size, peerIds.length);
});

test('lost hello is retried on the same generation and a silent peer reaches a stable, retryable failure', async t => {
  let tick!: () => void;
  let now = Date.now();
  t.mock.method(Date,'now',() => now);
  t.mock.method(globalThis,'setInterval',(fn:()=>void) => { tick=fn; return 0; });
  const previous = globalThis.RTCPeerConnection;
  globalThis.RTCPeerConnection = FakeConnection as unknown as typeof RTCPeerConnection;
  t.after(() => { globalThis.RTCPeerConnection = previous; });
  const sent: any[] = [];
  let peer!: PeerSnapshot;
  const manager = new PeerManager({roomId:'room', localId:'a',sessionId:'one',iceServers:[],
    sendSignal:(_,wire) => { sent.push(wire); }, onPeers: peers => { [peer] = peers; }});
  t.after(() => manager.close());
  manager.observePeer('b','two');
  const pc = manager.getConnection('b') as unknown as FakeConnection;
  await new Promise(resolve=>setImmediate(resolve));
  assert.match(peer.detail,/信令握手/);
  now += 3000; tick();
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(sent.map(s=>[s.payload.state,s.connectionId]),[['hello','one.two.0'],['hello','one.two.0']]);
  for (let i=0;i<4;i++) {
    now += 26000; tick();
    await new Promise(resolve=>setImmediate(resolve));
  }
  assert.equal(peer.state,'Failed');
  assert.match(peer.detail,/信令握手超时/);
  pc.onsignalingstatechange!();
  pc.iceConnectionState = 'disconnected';
  pc.oniceconnectionstatechange!();
  now += 26000; tick();
  assert.equal(peer.state,'Failed');
  manager.retry('b');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(peer.state,'Connecting');
  assert.equal(sent.at(-1).payload.state,'hello');
  assert.equal(manager.getConnection('b'),pc as any);
});

test('pending SDP, candidate checks and the SCTP channel have separate progress; an unanswered offer can be retried', async t => {
  const previous = globalThis.RTCPeerConnection;
  globalThis.RTCPeerConnection = FakeConnection as unknown as typeof RTCPeerConnection;
  t.after(() => { globalThis.RTCPeerConnection = previous; });
  let peer!: PeerSnapshot;
  const sent: any[] = [];
  const manager = new PeerManager({roomId:'room',localId:'a',sessionId:'one',iceServers:[],
    sendSignal:(_,wire) => { sent.push(wire); }, onPeers:peers=>{ [peer] = peers; }});
  t.after(()=>manager.close());
  manager.observePeer('b','two');
  const incoming = (epoch:number,type:string,payload:object) => ({
    protocolVersion:1,roomId:'room',fromClientId:'b',toClientId:'a',sessionId:'two',toSessionId:'one',
    connectionId:'one.two.'+epoch,messageId:crypto.randomUUID(),timestamp:Date.now(),expiresAt:Date.now()+30_000,type,payload
  });
  await manager.receiveSignal(incoming(0,'status',{state:'ready'}));
  const initial = manager.getConnection('b') as unknown as FakeConnection;
  initial.onnegotiationneeded!();
  await new Promise(resolve=>setImmediate(resolve));
  assert.match(peer.detail,/等待对方返回 SDP 应答/);
  manager.retry('b');
  assert.equal(initial.closed,true);
  const next = manager.getConnection('b') as unknown as FakeConnection;
  await manager.receiveSignal(incoming(1,'status',{state:'ready'}));
  next.onnegotiationneeded!();
  await new Promise(resolve=>setImmediate(resolve));
  const offer = sent.at(-1);
  assert.equal(offer.type,'offer');
  assert.equal(offer.connectionId,'one.two.1');
  await manager.receiveSignal(incoming(1,'answer',{sdp:'v=0\r\n',negotiationId:offer.payload.negotiationId}));
  next.iceConnectionState='checking'; next.oniceconnectionstatechange!();
  assert.match(peer.detail,/检查 ICE 候选/);
  next.iceConnectionState='completed'; next.oniceconnectionstatechange!();
  assert.match(peer.detail,/等待数据通道打开/);
  assert.equal(peer.open,false);
});

test('a leader that forgot the generation honors a reset from the same peer session', async t => {
  const previous = globalThis.RTCPeerConnection;
  globalThis.RTCPeerConnection = FakeConnection as unknown as typeof RTCPeerConnection;
  t.after(() => { globalThis.RTCPeerConnection = previous; });
  const sent:any[] = [];
  const manager = new PeerManager({roomId:'room',localId:'a',sessionId:'one',iceServers:[],
    sendSignal:(_,wire)=>{ sent.push(wire); }});
  t.after(()=>manager.close());
  manager.observePeer('b','two');
  const first = manager.getConnection('b') as unknown as FakeConnection;
  await manager.receiveSignal({protocolVersion:1, roomId:'room',fromClientId:'b',toClientId:'a',sessionId:'two',toSessionId:'one',
    connectionId:'one.two.7',messageId:crypto.randomUUID(),timestamp:Date.now(),expiresAt:Date.now()+30000,type:'status',payload:{state:'reset'}});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(first.closed,true);
  assert.equal(sent.at(-1).connectionId,'one.two.8');
  assert.equal(sent.at(-1).payload.state,'hello');
});

test('queues early ICE, ignores duplicate SDP and stale generations, releases old peers and listeners', async t => {
  t.mock.method(globalThis, 'setInterval', () => 0 as any);
  const previous = globalThis.RTCPeerConnection;
  globalThis.RTCPeerConnection = FakeConnection as unknown as typeof RTCPeerConnection;
  t.after(() => { globalThis.RTCPeerConnection = previous; });
  const sent: any[] = [];
  const manager = new PeerManager({ roomId: 'test', localId: 'bob', sessionId: 'b', iceServers: [], sendSignal: (_, data) => { sent.push(data); } });
  t.after(() => manager.close());
  const now = Date.now();
  const signal = (type: string, payload: any, change: object = {}) => ({
    protocolVersion: 1, roomId: 'test', fromClientId: 'alice', toClientId: 'bob', sessionId: 'a', toSessionId: 'b',
    connectionId: 'a.b.0', messageId: crypto.randomUUID(), type, payload, timestamp: now, expiresAt: now+30000, ...change
  });
  manager.observePeer('alice', 'a');
  const pc = manager.getConnection('alice') as unknown as FakeConnection;
  const candidate = signal('candidate', { candidate: 'candidate:1', usernameFragment: 'x' });
  await manager.receiveSignal(candidate);
  assert.equal(pc.candidates.length, 0);
  const offer = signal('offer', { negotiationId: 'n1', sdp: 'v=0\r\na=ice-ufrag:x\r\n' });
  await manager.receiveSignal(offer);
  await manager.receiveSignal(candidate);
  await manager.receiveSignal(offer);
  await manager.receiveSignal({...offer, messageId: crypto.randomUUID()});
  assert.equal(pc.candidates.length, 1);
  assert.equal(pc.descriptions.length, 1);
  assert.equal(sent.filter(v => v.type === 'answer').length, 1);
  // An MQTT last-will or heartbeat timeout can be followed by the very same tab session.
  manager.removePeer('alice', 'a');
  manager.observePeer('alice', 'a');
  const waiting = manager.getConnection('alice') as unknown as FakeConnection;
  await manager.receiveSignal(offer);
  assert.equal(waiting.descriptions.length, 0);
  assert.equal(sent.at(-1)?.payload?.state, 'reset');
  await manager.receiveSignal(signal('status', {state:'hello'}, {connectionId:'a.b.1'}));
  assert.equal(waiting.closed, true);
  const resumed = manager.getConnection('alice') as unknown as FakeConnection;
  await manager.receiveSignal({...offer, connectionId:'a.b.1', messageId:crypto.randomUUID()});
  assert.equal(resumed.descriptions.length, 1);
  manager.observePeer('alice','new_a');
  assert.equal(pc.closed, true);
  const replacement = manager.getConnection('alice') as unknown as FakeConnection;
  await manager.receiveSignal(offer);
  manager.removePeer('alice','a');
  manager.observePeer('alice','a');
  assert.equal(manager.getConnection('alice'), replacement as any);
  assert.equal(replacement.descriptions.length, 0);
  await manager.receiveSignal(signal('leave', {}, { sessionId:'new_a', connectionId:'new_a.b.0' }));
  assert.equal(replacement.closed, true);
  assert.equal(manager.getConnection('alice'), undefined);
  manager.close();
  manager.observePeer('other','c');
  assert.equal(manager.getConnection('other'), undefined);
});

test('browser-rejected ICE configurations produce an actionable failure and release on leave', t => {
  const previous = globalThis.RTCPeerConnection;
  globalThis.RTCPeerConnection = class {
    constructor() { throw new DOMException('ICE configuration rejected', 'NotSupportedError'); }
  } as unknown as typeof RTCPeerConnection;
  t.after(() => { globalThis.RTCPeerConnection = previous; });
  let snapshot: PeerSnapshot[] = [];
  const manager = new PeerManager({ roomId:'r', localId:'a', sessionId:'one', iceServers:[],
    sendSignal() {}, onPeers: peers => { snapshot = peers; } });
  t.after(() => manager.close());
  manager.observePeer('b','two');
  assert.equal(snapshot[0]?.state, 'Failed');
  assert.equal(snapshot[0]?.open, false);
  assert.match(snapshot[0]?.detail, /STUN\/TURN/);
  manager.removePeer('b','two');
  assert.deepEqual(snapshot, []);
});


test('updating ICE restarts existing PCs in place, retries construction failures and rolls back invalid settings', t => {
  const previous = globalThis.RTCPeerConnection;
  const applied: RTCIceServer[] = [{urls:'stun:127.0.0.1:3478'}];
  let rejectCreation = true;
  class ConfigConnection extends FakeConnection {
    config: RTCConfiguration;
    restarts = 0;
    rejectSetting = false;
    constructor(config: RTCConfiguration) {
      super();
      if (rejectCreation) throw new TypeError('invalid configuration');
      this.config = config;
    }
    getConfiguration() { return this.config; }
    setConfiguration(config: RTCConfiguration) {
      if (this.rejectSetting && config.iceServers !== applied) throw new TypeError('rejected settings');
      this.config = config;
    }
    restartIce() { this.restarts++; }
  }
  globalThis.RTCPeerConnection = ConfigConnection as unknown as typeof RTCPeerConnection;
  t.after(() => { globalThis.RTCPeerConnection = previous; });
  const manager = new PeerManager({roomId:'r',localId:'a',sessionId:'one',iceServers:[],sendSignal() {}});
  t.after(() => manager.close());
  manager.observePeer('b','two');
  assert.equal(manager.getConnection('b'),undefined);
  assert.throws(() => manager.updateIceServers(applied), /STUN\/TURN/);
  rejectCreation = false;
  manager.updateIceServers(applied);
  const b = manager.getConnection('b') as unknown as ConfigConnection;
  assert.deepEqual(b.getConfiguration().iceServers,applied);
  manager.observePeer('c','three');
  const c = manager.getConnection('c') as unknown as ConfigConnection;
  const next = [{urls:'stun:127.0.0.1:3479'}];
  c.rejectSetting = true;
  assert.throws(() => manager.updateIceServers(next), /STUN\/TURN/);
  assert.deepEqual(b.getConfiguration().iceServers,applied);
  assert.equal(b.restarts,0);
  c.rejectSetting = false;
  manager.updateIceServers(next);
  assert.equal(b,manager.getConnection('b') as any);
  assert.equal(c,manager.getConnection('c') as any);
  assert.deepEqual(b.getConfiguration().iceServers,next);
  assert.equal(b.restarts,1);
  assert.equal(c.restarts,1);
  manager.observePeer('d','four');
  assert.deepEqual(manager.getConnection('d')?.getConfiguration().iceServers,next);
});
