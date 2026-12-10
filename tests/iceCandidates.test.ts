import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as settle } from 'node:timers/promises';
import { PeerManager } from '../services/peerManager';
import type { Signal } from '../services/signalingService';

const sdp = (fragment: string) => 'v=0\r\na=ice-ufrag:' + fragment + '\r\n';

class CandidateConnection {
  signalingState = 'stable';
  localDescription?: RTCSessionDescriptionInit;
  remoteDescription?: RTCSessionDescriptionInit;
  onnegotiationneeded?: () => void;
  applied: RTCIceCandidateInit[] = [];
  createDataChannel() { return { readyState:'connecting', close() {} }; }
  async setLocalDescription() {
    this.localDescription = { type:'offer', sdp:sdp('local') };
    this.signalingState = 'have-local-offer';
  }
  async setRemoteDescription(value: RTCSessionDescriptionInit) {
    this.remoteDescription = value;
    this.signalingState = 'stable';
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
  return {pc,incoming,offer,candidate};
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
