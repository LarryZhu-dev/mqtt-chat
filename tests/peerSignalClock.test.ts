import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import test, { type TestContext } from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { PeerManager } from '../services/peerManager';
import { PeerSignalClock } from '../services/peerSignalClock';
import type { Signal } from '../services/signalingService';

test('clock calibration requires a timely, unconsumed challenge and advances on monotonic time', () => {
  let monotonic = 0;
  const clock = new PeerSignalClock(() => monotonic);
  const nonce = clock.request()!;
  assert.ok(nonce);
  assert.equal(clock.request(),undefined);
  assert.equal(clock.accept(crypto.randomUUID(),1000,31000),false);
  monotonic = 200;
  assert.equal(clock.accept(nonce,1000,31000),true);
  assert.equal(clock.now(),1100);
  assert.equal(clock.accept(nonce,100000,130000),false);
  monotonic = 6200;
  assert.equal(clock.now(),7100);
  const late = clock.request()!;
  monotonic += 6001;
  assert.equal(clock.accept(late,100000,130000),false);
  const expired = clock.request()!;
  monotonic += 100;
  assert.equal(clock.accept(expired,10000,10001),false);
  assert.equal(clock.shouldReply(nonce),true);
  assert.equal(clock.shouldReply(nonce),false);
  assert.equal(clock.shouldReply(crypto.randomUUID()),false);
});

class Connection {
  signalingState = 'stable';
  connectionState = 'new';
  iceConnectionState = 'new';
  remoteDescription?: RTCSessionDescriptionInit;
  localDescription?: RTCSessionDescriptionInit;
  onnegotiationneeded?: () => void;
  acceptedDescriptions = 0;
  createDataChannel() {
    setImmediate(() => this.onnegotiationneeded?.());
    return {readyState:'connecting',close() {}};
  }
  getSenders() { return []; }
  async setLocalDescription() {
    const type = this.signalingState === 'have-remote-offer' ? 'answer' : 'offer';
    this.localDescription = {type,sdp:'v=0\r\n'};
    this.signalingState = type === 'offer' ? 'have-local-offer' : 'stable';
  }
  async setRemoteDescription(value: RTCSessionDescriptionInit) {
    this.acceptedDescriptions++;
    this.remoteDescription = value;
    this.signalingState = value.type === 'offer' ? 'have-remote-offer' : 'stable';
  }
  close() {}
}

async function negotiate(t: TestContext, delta: number) {
  const context = new AsyncLocalStorage<number>();
  const now = Date.now;
  t.mock.method(Date,'now',() => now() + (context.getStore() ?? 0));
  const previous = globalThis.RTCPeerConnection;
  globalThis.RTCPeerConnection = Connection as unknown as typeof RTCPeerConnection;
  t.after(() => { globalThis.RTCPeerConnection = previous; });
  const pending: Signal[] = [], sent: Signal[] = [];
  const endpoint = (id: string) => new PeerManager({roomId:'r',localId:id,sessionId:id,iceServers:[],
    sendSignal:(_,wire) => { pending.push(wire as Signal); sent.push(wire as Signal); }});
  const a = endpoint('a'), b = endpoint('b');
  t.after(() => { a.close(); b.close(); });
  context.run(delta,() => a.observePeer('b','b'));
  context.run(0,() => b.observePeer('a','a'));
  for (let i=0; i<30; i++) {
    await settle();
    for (const wire of pending.splice(0)) {
      if (wire.toClientId === 'a') await context.run(delta,() => a.receiveSignal(wire));
      else await context.run(0,() => b.receiveSignal(wire));
    }
  }
  const offerer = a.getConnection('b') as unknown as Connection;
  const answerer = b.getConnection('a') as unknown as Connection;
  assert.equal(offerer.remoteDescription?.type,'answer');
  assert.equal(answerer.remoteDescription?.type,'offer');
  assert.equal(sent.some(w => w.type === 'clock-request'),delta !== 0);
  const before = answerer.acceptedDescriptions;
  const offer = sent.find(w => w.type === 'offer')!;
  const stale = {...offer,messageId:crypto.randomUUID(),payload:{...offer.payload,negotiationId:'late'},
    timestamp:now()+delta-32000,expiresAt:now()+delta-2000};
  await b.receiveSignal(stale);
  await b.receiveSignal(offer);
  await b.receiveSignal({...offer,sessionId:'another',messageId:crypto.randomUUID(),payload:{...offer.payload,negotiationId:'wrong'}});
  assert.equal(answerer.acceptedDescriptions,before);
}

for (const delta of [0,8000,180000,-180000]) {
  test(`peers exchange SDP with ${delta} ms clock offset and still reject stale or wrong-session offers`,t => negotiate(t,delta));
}
