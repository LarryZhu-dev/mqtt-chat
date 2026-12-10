import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as settle} from 'node:timers/promises';
import {PeerManager, type PeerSnapshot} from '../services/peerManager.ts';
import type {Signal} from '../services/signalingService.ts';

const line = (address:string, type = 'host', proto = 'UDP') =>
  `candidate:1 1 ${proto} 2130706431 ${address} 49999 typ ${type}`;
const description = (ufrag:string, candidate = '') =>
  `v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=mid:0\r\na=ice-ufrag:${ufrag}\r\n` +
  (candidate ? `a=${candidate}\r\n` : '');

test('gathered, embedded and applied candidates remain visible with empty or missing stats, scoped to the active ICE generation',async t=>{
  let tick!:()=>void;
  t.mock.method(globalThis,'setInterval',(fn:()=>void)=>{tick=fn; return 0;});
  class Connection {
    localDescription?:RTCSessionDescriptionInit;
    remoteDescription?:RTCSessionDescriptionInit;
    localFragment='local-one';
    connectionState='new';
    signalingState='stable';
    hideStats=false;
    onicecandidate?:(e:{candidate:RTCIceCandidateInit})=>void;
    rows=new Map();
    async getStats(){ if(this.hideStats) throw Error('unavailable'); return this.rows; }
    async setRemoteDescription(value:RTCSessionDescriptionInit){this.remoteDescription=value; this.signalingState='have-remote-offer';}
    async setLocalDescription(){this.localDescription={type:'answer',sdp:description(this.localFragment)}; this.signalingState='stable';}
    async addIceCandidate(c:RTCIceCandidateInit){if(c.candidate?.includes('192.0.2.99')) throw Error('rejected');}
    close(){}
  }
  const original=globalThis.RTCPeerConnection;
  globalThis.RTCPeerConnection=Connection as unknown as typeof RTCPeerConnection;
  t.after(()=>{globalThis.RTCPeerConnection=original;});
  let peer!:PeerSnapshot;
  const manager=new PeerManager({localId:'b',roomId:'room',sessionId:'b',iceServers:[],
    sendSignal:()=>{},onPeers:peers=>{[peer]=peers;}});
  t.after(()=>manager.close());
  manager.observePeer('a','a');
  const pc=manager.getConnection('a') as unknown as Connection;
  async function receive(type:Signal['type'],payload:Signal['payload']) {
    const timestamp=Date.now();
    await manager.receiveSignal({protocolVersion:1, roomId:'room',fromClientId:'a',toClientId:'b',
      sessionId:'a',toSessionId:'b',connectionId:'a.b.0',messageId:crypto.randomUUID(),timestamp,expiresAt:timestamp+30000,type,payload});
  }
  const candidate=(address:string,ufrag:string,type?:string)=>receive('candidate',{
    candidate:line(address,type),sdpMid:'0',usernameFragment:ufrag
  });
  await candidate('2001:db8::3','one','srflx');
  assert.equal(peer.remoteDirectPaths,undefined); // Queued before remote SDP.
  await receive('offer',{negotiationId:'first',sdp:description('one',line('private-device.local'))});
  assert.equal(peer.remoteDirectPaths,'IPv6 UDP STUN 映射、UDP 设备接口');
  pc.onicecandidate!({candidate:{sdpMid:'0',usernameFragment:'local-one',candidate:line('10.0.0.7')}});
  assert.equal(peer.localDirectPaths,'IPv4 UDP 设备接口');
  await candidate('192.0.2.99','one');
  await candidate('192.0.2.100','obsolete');
  assert.equal(peer.remoteDirectPaths,'IPv6 UDP STUN 映射、UDP 设备接口');
  tick(); await settle();
  pc.hideStats=true;
  tick(); await settle();
  assert.equal(peer.remoteDirectPaths,'IPv6 UDP STUN 映射、UDP 设备接口');
  assert.equal(peer.localDirectPaths,'IPv4 UDP 设备接口');
  assert.equal(peer.open,false);
  assert.doesNotMatch(JSON.stringify(peer),/192\.0\.2|10\.0\.0|2001:db8|private-device|49999/);

  pc.localFragment='local-two';
  await receive('offer',{negotiationId:'second',sdp:description('two')});
  pc.onicecandidate!({candidate:{sdpMid:'0',usernameFragment:'local-one',candidate:line('10.0.0.7')}});
  pc.hideStats=false;
  pc.rows.set('old',{type:'remote-candidate',candidateType:'srflx',address:'2001:db8::3',protocol:'udp',usernameFragment:'one'});
  tick(); await settle();
  assert.equal(peer.localDirectPaths,'');
  assert.equal(peer.remoteDirectPaths,'');
  await candidate('new-device.local','two');
  assert.equal(peer.remoteDirectPaths,'UDP 设备接口');
});
