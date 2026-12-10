const utf8 = new TextEncoder();
const encode = (bytes: Uint8Array) => {
  let result = '';
  for (let i = 0; i < bytes.length; i += 8192) result += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(result);
};
const decode = (value: string) => Uint8Array.from(atob(value), c => c.charCodeAt(0));

/** Use a separate HKDF context from the directed signaling protocol. */
export class RoomControl {
  private key?: Promise<CryptoKey>;
  constructor(roomId: string, secret?: string) {
    if (!secret) return;
    this.key = crypto.subtle.importKey('raw', decode(secret.replace(/-/g, '+').replace(/_/g, '/')), 'HKDF', false, ['deriveKey'])
      .then(key => crypto.subtle.deriveKey({name:'HKDF', hash:'SHA-256', salt:utf8.encode(roomId), info:utf8.encode('darkmqtt:room-control:v1')},
        key, {name:'AES-GCM', length:256}, false, ['encrypt','decrypt']));
  }

  async seal(topic: string, value: object) {
    if (!this.key) return JSON.stringify(value);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const bytes = await crypto.subtle.encrypt({name:'AES-GCM', iv, additionalData:utf8.encode(topic)}, await this.key, utf8.encode(JSON.stringify(value)));
    return JSON.stringify({iv:encode(iv), encrypted:encode(new Uint8Array(bytes))});
  }

  async open(topic: string, wire: any) {
    if (!this.key) {
      if (wire?.encrypted) throw new Error('需要完整的私密房间邀请链接');
      return wire;
    }
    if (typeof wire?.iv !== 'string' || typeof wire?.encrypted !== 'string') throw new Error('房间邀请密钥不匹配');
    const bytes = await crypto.subtle.decrypt({name:'AES-GCM', iv:decode(wire.iv), additionalData:utf8.encode(topic)}, await this.key, decode(wire.encrypted));
    return JSON.parse(new TextDecoder().decode(bytes));
  }
}
