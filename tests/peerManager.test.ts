import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { observedDirectPaths, selectedRoute, PeerManager, type PeerSnapshot } from '../services/peerManager.ts';

function stats(...rows: any[]): RTCStatsReport {
  return new Map(rows.map(r => [r.id, r])) as unknown as RTCStatsReport;
}
test('route reads the selected pair only, redacts addresses, and never labels relay as direct', () => {
  const transport = { id: 't', type: 'transport', selectedCandidatePairId: 'p' };
  const pair = { id: 'p', type: 'candidate-pair', localCandidateId: 'l', remoteCandidateId: 'r' };
  const local = { id: 'l', candidateType: 'host', address: '2001:db8::1', protocol: 'udp' };
  const remote = { id: 'r', candidateType: 'srflx', address: '2001:db8::2' };
  const route = (...parts: any[]) => selectedRoute(stats(...parts));
  assert.deepEqual(route(transport,pair,local,remote), { state: 'IPv6 P2P Direct', protocol: 'UDP', detail: '选中的直连路径使用了 STUN 映射' });
  assert.equal(route(transport,pair,local,{ ...remote, candidateType: 'relay' }).state, 'TURN Relay');
  assert.equal(route({ ...pair, selected: true },{ ...local, address: '192.0.2.1' },{ ...remote, address: '192.0.2.2' }).state, 'IPv4 P2P Direct');
  assert.equal(route({ ...pair, nominated: true, state: 'succeeded' },local,remote).state, 'Connected');
  assert.equal(route(transport,pair,{...local,address:'abc.local'}, {...remote,address:''}).state, 'Connected');
});

test('candidate diagnostics distinguish observed paths from selected paths without exposing addresses', () => {
  const report = stats(
    {id:'1',type:'local-candidate',candidateType:'host',address:'node.local',protocol:'udp'},
    {id:'2',type:'local-candidate',candidateType:'host',address:'2001:db8::1',protocol:'tcp'},
    {id:'3',type:'remote-candidate',candidateType:'srflx',address:'198.51.100.4',protocol:'udp'},
    {id:'4',type:'remote-candidate',candidateType:'relay',address:'198.51.100.7',protocol:'udp'}
  );
  assert.deepEqual(observedDirectPaths(report),{
    localDirectPaths:'IPv6 TCP 设备接口、UDP 设备接口',remoteDirectPaths:'IPv4 UDP STUN 映射'
  });
  assert.equal(selectedRoute(report).state,'Connected');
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
  restarts = 0;
  channel = {readyState:'connecting',close() {},onopen:undefined as (()=>void) | undefined};
  close() { this.closed = true; }
  restartIce() { this.restarts++; }
  createDataChannel() { return this.channel; }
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

function timedPeer(t: TestContext, local: 'a' | 'b') {
  let tick!: () => void;
  let now = Date.now();
  t.mock.method(Date,'now',() => now);
  t.mock.method(globalThis,'setInterval',(fn:()=>void) => { tick=fn; return 0; });
  const original = globalThis.RTCPeerConnection;
  globalThis.RTCPeerConnection = FakeConnection as unknown as typeof RTCPeerConnection;
  t.after(() => { globalThis.RTCPeerConnection = original; });
  const wires: any[] = [];
  const remote = local === 'a' ? 'b' : 'a';
  let peer!: PeerSnapshot;
  const manager = new PeerManager({roomId:'room',localId:local,sessionId:local,iceServers:[],
    sendSignal:(_, wire) => { wires.push(wire); }, onPeers:peers => { [peer] = peers; }});
  manager.observePeer(remote,remote);
  t.after(() => manager.close());
  const pc = manager.getConnection(remote) as unknown as FakeConnection;
  return {pc,wires,manager,snapshot:()=>peer,
    advance(ms: number) { now += ms; tick(); },
    async receive(type: string, payload: object) {
      await manager.receiveSignal({protocolVersion:1,roomId:'room',fromClientId:remote,toClientId:local,
        sessionId:remote,toSessionId:local,connectionId:'a.b.0',messageId:crypto.randomUUID(),
        timestamp:now,expiresAt:now+30_000,type,payload});
    }};
}

test('each advancing stage gets time to finish even when total negotiation outlasts the initial deadline', async t => {
  const {pc,wires,advance,receive,snapshot} = timedPeer(t,'a');
  advance(16_000);
  await receive('status',{state:'ready'});
  pc.onnegotiationneeded!();
  await new Promise(resolve => setImmediate(resolve));
  const offer = wires.find(w => w.type === 'offer');
  advance(14_000);
  await receive('answer',{negotiationId:offer.payload.negotiationId,sdp:'v=0\r\n'});
  advance(20_000);
  pc.iceConnectionState='checking'; pc.oniceconnectionstatechange!();
  advance(20_000);
  pc.iceConnectionState='connected'; pc.oniceconnectionstatechange!();
  advance(20_000);
  pc.connectionState='connected'; pc.oniceconnectionstatechange!();
  advance(20_000);
  assert.equal(pc.closed,false);
  assert.equal(pc.restarts,0);
  assert.equal(wires.filter(w=>w.type==='offer').length,1);
  pc.channel.readyState='open'; pc.channel.onopen!();
  assert.equal(snapshot().open,true);
});

test('network availability retries a failed path and leaves ongoing or working connections alone', async t => {
  const {manager,pc,advance,receive,snapshot} = timedPeer(t,'a');
  manager.retryAfterNetworkChange();
  assert.equal(pc.closed,false);
  for (let i=0;i<4;i++) advance(26_000);
  assert.equal(snapshot().state,'Failed');
  manager.retryAfterNetworkChange();
  assert.equal(snapshot().state,'Connecting');
  await receive('status',{state:'ready'});
  pc.channel.readyState='open'; pc.channel.onopen!();
  manager.retryAfterNetworkChange();
  assert.equal(snapshot().open,true);
  assert.equal(pc.closed,false);
  assert.equal(pc.restarts,0);
});

test('repeated readiness cannot defer the watchdog; an unanswered offer is resent without losing late answers', async t => {
  const {pc,wires,advance,receive,snapshot} = timedPeer(t,'a');
  await receive('status',{state:'ready'});
  pc.onnegotiationneeded!();
  await new Promise(resolve => setImmediate(resolve));
  advance(24_000);
  await receive('status',{state:'ready'});
  pc.onsignalingstatechange!();
  advance(2_000);
  await new Promise(resolve => setImmediate(resolve));
  const offers = wires.filter(w=>w.type==='offer');
  assert.equal(offers.length,2);
  assert.equal(offers[0].payload.negotiationId,offers[1].payload.negotiationId);
  assert.equal(offers[0].connectionId,offers[1].connectionId);
  assert.match(snapshot().detail,/重新发送连接请求/);
  await receive('answer',{negotiationId:offers[0].payload.negotiationId,sdp:'v=0\r\n'});
  assert.equal(pc.signalingState,'stable');
  assert.equal(pc.closed,false);
});

test('the answering peer does not reset a viable remote transport on its own timer and still fails on sustained silence', async t => {
  const {pc,wires,advance,receive,snapshot} = timedPeer(t,'b');
  await receive('offer',{negotiationId:'offer',sdp:'v=0\r\n'});
  pc.iceConnectionState='checking'; pc.oniceconnectionstatechange!();
  for (let i=0; i<4; i++) {
    advance(24_000);
    pc.oniceconnectionstatechange!();
    await receive('status',{state:'hello'});
    advance(2_000);
    await new Promise(resolve=>setImmediate(resolve));
  }
  assert.equal(pc.closed,false);
  assert.equal(wires.some(w=>w.type==='ice-restart' || w.payload.state==='reset'),false);
  assert.equal(snapshot().state,'Failed');
  assert.match(snapshot().detail,/没有可用的备用线路/);
});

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
  assert.match(peer.detail,/正在联系对方设备/);
  now += 3000; tick();
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(sent.map(s=>[s.payload.state,s.connectionId]),[['hello','one.two.0'],['hello','one.two.0']]);
  for (let i=0;i<4;i++) {
    now += 26000; tick();
    await new Promise(resolve=>setImmediate(resolve));
  }
  assert.equal(peer.state,'Failed');
  assert.match(peer.detail,/联系对方超时/);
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
  const incoming = (epoch:number,type:string,payload:object) => {
    const now = Date.now();
    return {protocolVersion:1,roomId:'room',fromClientId:'b',toClientId:'a',sessionId:'two',toSessionId:'one',
      connectionId:'one.two.'+epoch,messageId:crypto.randomUUID(),timestamp:now,expiresAt:now+30_000,type,payload};
  };
  await manager.receiveSignal(incoming(0,'status',{state:'ready'}));
  const initial = manager.getConnection('b') as unknown as FakeConnection;
  initial.onnegotiationneeded!();
  await new Promise(resolve=>setImmediate(resolve));
  assert.match(peer.detail,/等待对方设备回应/);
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
  assert.match(peer.detail,/测试双方之间的线路/);
  next.iceConnectionState='completed'; next.oniceconnectionstatechange!();
  assert.match(peer.detail,/线路已接通|加密连接已建立/);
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
  const now = Date.now();
  await manager.receiveSignal({protocolVersion:1, roomId:'room',fromClientId:'b',toClientId:'a',sessionId:'two',toSessionId:'one',
    connectionId:'one.two.7',messageId:crypto.randomUUID(),timestamp:now,expiresAt:now+30000,type:'status',payload:{state:'reset'}});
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
  const answers = sent.filter(v => v.type === 'answer');
  assert.equal(answers.length, 2);
  assert.deepEqual(answers[0].payload,answers[1].payload);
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
  assert.match(snapshot[0]?.detail, /无法初始化 WebRTC/);
  manager.removePeer('b','two');
  assert.deepEqual(snapshot, []);
});


test('updating ICE restarts existing PCs in place, retries construction failures and rolls back invalid settings', t => {
  const previous = globalThis.RTCPeerConnection;
  const applied: RTCIceServer[] = [{urls:'stun:127.0.0.1:3478'}];
  let rejectCreation = true;
  class ConfigConnection extends FakeConnection {
    config: RTCConfiguration;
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
