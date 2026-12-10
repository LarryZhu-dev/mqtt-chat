const MAX_ROUND_TRIP = 6000;

/** A peer session's wall clock sampled by a fresh, bounded nonce round trip. */
export class PeerSignalClock {
  private pending?: { nonce: string; sent: number };
  private sample?: { remoteTime: number; received: number };
  private lastRequest = -Infinity;
  private lastReply = -Infinity;
  private lastReplyNonce?: string;

  constructor(private monotonic = () => performance.now()) {}

  get awaitingFirstSample(): boolean {
    return this.pending !== undefined && this.sample === undefined;
  }

  now(): number {
    if (!this.sample) return Date.now();
    return this.sample.remoteTime + this.monotonic() - this.sample.received;
  }

  request(): string | undefined {
    const now = this.monotonic();
    if (now - this.lastRequest < MAX_ROUND_TRIP) return;
    this.lastRequest = now;
    this.pending = {nonce:crypto.randomUUID(), sent:now};
    return this.pending.nonce;
  }

  shouldReply(nonce: string): boolean {
    const now = this.monotonic();
    if (nonce === this.lastReplyNonce || now-this.lastReply < 1000) return false;
    this.lastReply = now;
    this.lastReplyNonce = nonce;
    return true;
  }

  accept(nonce: string, timestamp: number, expiresAt: number): boolean {
    if (!this.pending || nonce !== this.pending.nonce) return false;
    const received = this.monotonic();
    const elapsed = received - this.pending.sent;
    this.pending = undefined;
    if (elapsed < 0 || elapsed > MAX_ROUND_TRIP || timestamp + elapsed / 2 >= expiresAt) return false;
    this.sample = {remoteTime:timestamp + elapsed / 2, received};
    return true;
  }
}
