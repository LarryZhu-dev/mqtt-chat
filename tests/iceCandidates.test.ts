import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as settle } from 'node:timers/promises';
import { PeerManager } from '../services/peerManager';
import type { Signal } from '../services/signalingService';
import { additionalIceCandidates } from '../services/sdpIceCandidates';

const sdp = (fragment: string) => 'v=0\r\na=ice-ufrag:' + fragment + '\r\n';

class CandidateConnection {
  signalingState = 'stable';
  localDescription?: RTCSessionDescriptionInit;
  remoteDescription?: RTCSessionDescriptionInit;
  onnegotiationneeded?: () => void;
  onicegatheringstatechange?: () => void;
  iceGatheringState = 'new';
  descriptions = 0;
  applied: RTCIceCandidateInit[] = [];
  createDataChannel() { return { readyState:'connecting', close() {} }; }
  async setLocalDescription() {
    const type=this.signalingState === 'have-remote-offer' ? 'answer' : 'offer';
    this.localDescription = {type,sdp:sdp('local')+'a=ice-pwd:local-password\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=mid:data\r\n'};
    this.signalingState = type === 'answer' ? 'stable' : 'have-local-offer';
  }
  async setRemoteDescription(value: RTCSessionDescriptionInit) {
    this.remoteDescription = value;
    this.descriptions++;
    this.signalingState = value.type === 'offer' ? 'have-remote-offer' : 'stable';
  }
  async addIceCandidate(candidate: RTCIceCandidateInit) { this.applied.push(candidate); }
  close() {}
}

async function connectedSignaling(t: TestContext) {
  const original = globalThis.RTCPeerConnection;
  globalThis.RTCPeerConnection = CandidateConnection as unknown as typeof RTCPeerConnection;
  t.after(() => { globalThis.RTCPeerConnection = original; });
  const sent: Signal[] = [];
  const manager = new PeerManager({ roomId:'room', localId:'a', sessionId:'one', iceServers:[],
    sendSignal:(_, wire) => { sent.push(wire as Signal); } });
  t.after(() => manager.close());
  const incoming = (type: Signal['type'], payload: Signal['payload']) => {
    const timestamp = Date.now();
    return manager.receiveSignal({
      type, payload, protocolVersion:1, roomId:'room', fromClientId:'b', toClientId:'a',
      sessionId:'two', toSessionId:'one', connectionId:'one.two.0', messageId:crypto.randomUUID(),
      timestamp, expiresAt:timestamp+30000
    });
  };
  manager.observePeer('b','two');
  await incoming('status',{state:'ready'});
  const pc = manager.getConnection('b') as unknown as CandidateConnection;
  async function offer() {
    pc.onnegotiationneeded!();
    await settle();
    return sent.filter(s => s.type === 'offer').at(-1)!.payload.negotiationId;
  }
  const candidate = (port: number, usernameFragment: string) => incoming('candidate',{
    candidate:`candidate:1 1 UDP 1694498815 198.51.100.1 ${port} typ srflx`, sdpMid:'0', usernameFragment
  });
  await incoming('answer',{negotiationId:await offer(), sdp:sdp('active')});
  return {pc,incoming,offer,candidate,sent};
}

test('offer glare preserves candidates for active ICE credentials and for the eventual answer', async t => {
  const {pc,incoming,offer,candidate} = await connectedSignaling(t);
  const negotiationId = await offer();
  await incoming('offer',{negotiationId:'collision1',sdp:sdp('active')});
  await candidate(4201,'active');
  await incoming('offer',{negotiationId:'collision2',sdp:sdp('next')});
  await candidate(4202,'next');
  assert.deepEqual(pc.applied.map(c => c.usernameFragment),['active']);
  await incoming('answer',{negotiationId,sdp:sdp('next')});
  assert.deepEqual(pc.applied.map(c => c.usernameFragment),['active','next']);
});

test('waiting candidates cannot crowd out a candidate matching the installed remote description', async t => {
  const {pc,candidate} = await connectedSignaling(t);
  for (let port=4300; port<4428; port++) await candidate(port,'other');
  assert.equal(pc.applied.length,0);
  await candidate(4428,'active');
  assert.deepEqual(pc.applied.map(c => c.usernameFragment),['active']);
});

test('a candidate with its ICE generation only in the candidate line waits for the matching SDP', async t => {
  const {pc,incoming,offer}=await connectedSignaling(t);
  const negotiationId=await offer();
  const candidate='candidate:1 1 UDP 1694498815 198.51.100.1 4500 typ srflx ufrag next';
  await incoming('candidate',{candidate,sdpMid:'0',usernameFragment:null});
  assert.equal(pc.applied.length,0);
  await incoming('answer',{negotiationId,sdp:sdp('next')});
  assert.deepEqual(pc.applied.map(c=>c.candidate),[candidate]);
});

const host = 'candidate:1 1 udp 100 192.0.2.1 4000 typ host';
const mapping = 'candidate:2 1 udp 90 198.51.100.1 4100 typ srflx';
const lines = (...values: string[]) => values.join('\r\n')+'\r\n';
const first = lines('v=0','a=ice-ufrag:g1','a=ice-pwd:accepted-password','m=application 9 UDP/DTLS/SCTP webrtc-datachannel',
  'a=mid:data','a='+host);
const complete = first + lines('a='+mapping,'a=end-of-candidates');

test('supplemental SDP uses the accepted transport credentials and puts end markers after every candidate', () => {
  const second = lines('m=audio 9 UDP/TLS/RTP/SAVPF 111','a=mid:audio','a=ice-ufrag:g2','a=ice-pwd:second-password');
  const restored = additionalIceCandidates(first+second, complete+second+lines('a='+mapping,'a=end-of-candidates'));
  assert.deepEqual(restored.map(c=>[c.sdpMid,c.sdpMLineIndex,c.usernameFragment,c.candidate]),[
    ['data',0,'g1',mapping],['audio',1,'g2',mapping],['data',0,'g1',''],['audio',1,'g2','']
  ]);
  for (const wrong of [complete.replace('g1','old'),complete.replace('accepted-password','old-password'),
    complete.replace('mid:data','mid:other'),complete.replace('m=application 9','m=audio 9'),
    complete.replace('m=application 9','m=application 0')]) assert.deepEqual(additionalIceCandidates(first,wrong),[]);
  assert.deepEqual(additionalIceCandidates(complete,complete),[]);
});

test('complete offer and answer recover missing candidates without reapplying SDP or duplicating candidates', async t => {
  const {pc,incoming,offer,sent}=await connectedSignaling(t);
  for (const type of ['answer','offer'] as const) {
    const negotiationId=type === 'answer' ? await offer() : 'peer-offer';
    await incoming(type,{negotiationId,sdp:first});
    const before=pc.descriptions;
    await incoming(type,{negotiationId,sdp:complete});
    await incoming(type,{negotiationId,sdp:complete});
    assert.equal(pc.descriptions,before);
    assert.deepEqual(pc.applied.map(c=>c.candidate),[mapping,'']);
    pc.applied=[];
  }
  pc.iceGatheringState='complete';
  pc.localDescription!.sdp += lines('a='+mapping,'a=end-of-candidates');
  const before=sent.filter(s=>s.type==='answer').length;
  pc.onicegatheringstatechange!();
  pc.onicegatheringstatechange!();
  await settle();
  assert.equal(sent.filter(s=>s.type==='answer').length,before+1);
});

test('a stalled connection publishes new local candidates once before slow gathering completes', async t => {
  let now=Date.now(),tick!:()=>void;
  t.mock.method(Date,'now',()=>now);
  t.mock.method(globalThis,'setInterval',(fn:()=>void)=>{tick=fn;return 0;});
  const {pc,sent,incoming}=await connectedSignaling(t);
  const offers=()=>sent.filter(s=>s.type==='offer');
  pc.iceGatheringState='gathering';
  now+=13000;
  tick(); await settle();
  assert.equal(offers().length,1);
  pc.localDescription!.sdp += lines('a='+host);
  tick(); await settle();
  assert.equal(offers().length,2);
  assert.equal(offers()[0].payload.negotiationId,offers()[1].payload.negotiationId);
  await incoming('status',{state:'hello',resendDescription:true});
  await settle();
  const afterResend=offers().length;
  pc.localDescription!.sdp += lines('a='+mapping);
  tick(); await settle();
  assert.equal(offers().length,afterResend);
  pc.iceGatheringState='complete';
  pc.localDescription!.sdp += lines('a=end-of-candidates');
  pc.onicegatheringstatechange!(); await settle();
  assert.equal(offers().length,afterResend+1);
});
