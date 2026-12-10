export const SIGNAL_TTL_MS = 30_000;
export const SIGNAL_WIRE_LIMIT = 128 * 1024;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true });

export type SignalType = 'offer' | 'answer' | 'candidate' | 'ice-restart' | 'leave' | 'status' | 'clock-request' | 'clock-response';
export interface Signal {
  protocolVersion: 1;
  roomId: string;
  fromClientId: string;
  toClientId: string;
  sessionId: string;
  toSessionId: string;
  connectionId: string;
  timestamp: number;
  expiresAt: number;
  messageId: string;
  type: SignalType;
  payload: Record<string, unknown>;
}

const base64url = (bytes: Uint8Array) => {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
};
const decode64 = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));

export const createInviteSecret = () => base64url(crypto.getRandomValues(new Uint8Array(32)));
export const isInviteSecret = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(v);
export const isPeerId = (v: unknown): v is string => typeof v === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(v);
export const isSessionId = isPeerId;
export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

async function roomKey(roomId: string, secret: string) {
  if (!isInviteSecret(secret)) throw new Error('房间邀请密钥无效');
  const key = await crypto.subtle.importKey('raw', decode64(secret), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({
    name: 'HKDF', hash: 'SHA-256', salt: textEncoder.encode(roomId), info: textEncoder.encode('darkmqtt/webrtc/signaling/v1')
  }, key, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

export function signalIsFresh(signal: Signal, now: number): boolean {
  return signal.timestamp <= now + 5000 && signal.expiresAt > now;
}

export function validSignalEnvelope(v: unknown, room: string, target: string, session: string): v is Signal {
  if (!isRecord(v) || !isRecord(v.payload) || v.protocolVersion !== 1 || v.roomId !== room ||
      v.toClientId !== target || v.toSessionId !== session || v.fromClientId === target ||
      !isPeerId(v.fromClientId) || !isSessionId(v.sessionId) || !isPeerId(v.messageId) ||
      typeof v.connectionId !== 'string' || !/^\w[\w.-]{0,180}$/.test(v.connectionId) ||
      typeof v.timestamp !== 'number' || !Number.isSafeInteger(v.timestamp) ||
      typeof v.expiresAt !== 'number' || !Number.isSafeInteger(v.expiresAt) ||
      v.expiresAt <= v.timestamp ||
      v.expiresAt - v.timestamp > SIGNAL_TTL_MS) return false;
  const p = v.payload;
  switch (v.type) {
    case 'clock-request':
    case 'clock-response':
      return typeof p.nonce === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(p.nonce);
    case 'offer':
    case 'answer':
      return isPeerId(p.negotiationId) && typeof p.sdp === 'string' && p.sdp.length <= 60_000 && p.sdp.startsWith('v=0');
    case 'candidate':
      return typeof p.candidate === 'string' && p.candidate.length <= 4096 &&
        (p.sdpMid == null || (typeof p.sdpMid === 'string' && p.sdpMid.length <= 80)) &&
        (p.sdpMLineIndex == null || (Number.isInteger(p.sdpMLineIndex) && Number(p.sdpMLineIndex) >= 0 && Number(p.sdpMLineIndex) <= 128)) &&
        (p.usernameFragment == null || (typeof p.usernameFragment === 'string' && p.usernameFragment.length <= 256));
    case 'status':
      return p.state === 'hello' || p.state === 'ready' || p.state === 'reset';
    case 'ice-restart':
    case 'leave':
      return true;
    default:
      return false;
  }
}

export class SignalCodec {
  private key?: Promise<CryptoKey>;
  private readonly roomId: string;
  private readonly secret?: string;
  constructor(roomId: string, secret?: string) {
    this.roomId = roomId;
    this.secret = secret;
    if (secret !== undefined && !isInviteSecret(secret)) throw new Error('房间邀请密钥无效');
  }
  private getKey() {
    return this.key ??= roomKey(this.roomId, this.secret!);
  }
  async seal(signal: Signal): Promise<unknown> {
    if (this.secret === undefined) return signal;
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const bytes = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await this.getKey(), textEncoder.encode(JSON.stringify(signal)));
    return { iv: base64url(iv), ciphertext: base64url(new Uint8Array(bytes)) };
  }
  async open(wire: unknown): Promise<unknown> {
    if (!isRecord(wire) || JSON.stringify(wire).length > SIGNAL_WIRE_LIMIT) return null;
    if (this.secret === undefined) return wire;
    if (typeof wire.iv !== 'string' || !/^[\w-]{16}$/.test(wire.iv) ||
        typeof wire.ciphertext !== 'string' || !/^[\w-]+$/.test(wire.ciphertext)) return null;
    try {
      const bytes = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: decode64(wire.iv) }, await this.getKey(), decode64(wire.ciphertext)
      );
      return JSON.parse(textDecoder.decode(bytes));
    } catch {
      return null;
    }
  }
}
