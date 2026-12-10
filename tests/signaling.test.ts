import test from 'node:test';
import assert from 'node:assert/strict';
import { SignalCodec, createInviteSecret, isInviteSecret, signalIsFresh, validSignalEnvelope, type Signal, SIGNAL_TTL_MS } from '../services/signalingService.ts';

const instant = Date.now();
const signal: Signal = {
  protocolVersion: 1, roomId: 'blue', fromClientId: 'alice', toClientId: 'bob', sessionId: 'a',
  toSessionId: 'b', connectionId: 'a.b.0', messageId: 'hello', timestamp: instant,
  expiresAt: instant + SIGNAL_TTL_MS, type: 'offer', payload: { negotiationId: 'offer-1', sdp: 'v=0\r\n' }
};
test('private signals authenticate the room, secret, and complete envelope; fresh IV for each message', async () => {
  const secret = createInviteSecret();
  assert.ok(isInviteSecret(secret));
  const codec = new SignalCodec('blue', secret);
  const wire = await codec.seal(signal) as { iv: string; ciphertext: string };
  assert.deepEqual(await new SignalCodec('blue', secret).open(wire), signal);
  assert.notDeepEqual(await codec.seal(signal), wire);
  assert.ok(!JSON.stringify(wire).includes('alice'));
  assert.equal(await new SignalCodec('other', secret).open(wire), null);
  assert.equal(await new SignalCodec('blue', createInviteSecret()).open(wire), null);
  const modified = { ...wire, ciphertext: (wire.ciphertext[0] === 'A' ? 'B' : 'A') + wire.ciphertext.slice(1) };
  assert.equal(await codec.open(modified), null);
  assert.equal(await codec.open(signal), null);
  assert.throws(() => new SignalCodec('blue', ''));
});

test('public signals are readable and enforce TTL, version, addressing, session and data limits', async () => {
  const codec = new SignalCodec('blue');
  assert.deepEqual(await codec.open(await codec.seal(signal)), signal);
  const valid = (v: unknown) => validSignalEnvelope(v, 'blue', 'bob', 'b') && signalIsFresh(v,instant);
  assert.ok(valid(signal));
  for (const changes of [
    { protocolVersion: 0 }, { fromClientId: 'bob' }, { fromClientId: '+/other' },
    { roomId: 'green' }, { toClientId: 'other' }, { toSessionId: 'old' }, { timestamp: instant + 10_000 },
    { expiresAt: instant }, { expiresAt: instant + SIGNAL_TTL_MS + 1 }, { type: 'unknown' },
    { payload: { sdp: 'v=0' } }, { type: 'candidate', payload: { candidate: 'x'.repeat(4097) } }
  ]) assert.ok(!valid({ ...signal, ...changes }));
  assert.equal(await codec.open({ large: 'a'.repeat(140_000) }), null);
});
