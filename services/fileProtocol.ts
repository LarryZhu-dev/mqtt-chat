const HEADER_SIZE = 68;
const MAGIC = 0x4d514631;
export const MAX_FRAME_SIZE = 64 * 1024;
export const WINDOW = 16;
export const uuidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
export const toHex = (bytes: Uint8Array) => Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('');
const fromHex = (hex: string) => Uint8Array.from(hex.match(/../g)!, v => parseInt(v, 16));

export function payloadCapacity(maxMessageSize: number) {
  const size = Math.floor(Math.min(maxMessageSize, MAX_FRAME_SIZE)) - HEADER_SIZE;
  if (!Number.isFinite(size) || size < 1) throw new Error('连接允许的数据块过小');
  return size;
}

// Versioned file fingerprint: SHA-256 chain of fixed-size leaf digests.
// Constant memory even when verifying multi-gigabyte files after reselection.
export async function fingerprint(file: Blob, cancelled: () => boolean = () => false) {
  const leaf = 4 * 1024 * 1024;
  let state = new Uint8Array(32);
  for (let start = 0; start < file.size; start += leaf) {
    if (cancelled()) throw new Error('文件校验已停止');
    const data = await file.slice(start, start + leaf).arrayBuffer();
    const pair = new Uint8Array(64);
    pair.set(state);
    pair.set(new Uint8Array(await crypto.subtle.digest('SHA-256', data)), 32);
    state = new Uint8Array(await crypto.subtle.digest('SHA-256', pair));
  }
  return toHex(state);
}

export async function encodeChunk(id: string, token: number, index: number, offset: number, data: ArrayBuffer) {
  const frame = new ArrayBuffer(HEADER_SIZE + data.byteLength);
  const view = new DataView(frame);
  const bytes = new Uint8Array(frame);
  view.setUint32(0, MAGIC);
  bytes.set(fromHex(id.replaceAll('-', '')), 4);
  view.setUint32(20, token);
  view.setUint32(24, index);
  view.setFloat64(28, offset);
  bytes.set(new Uint8Array(await crypto.subtle.digest('SHA-256', data)), 36);
  bytes.set(new Uint8Array(data), HEADER_SIZE);
  return frame;
}

export function decodeChunk(frame: ArrayBuffer) {
  if (frame.byteLength <= HEADER_SIZE || frame.byteLength > MAX_FRAME_SIZE) throw new Error('文件块长度无效');
  const view = new DataView(frame);
  if (view.getUint32(0) !== MAGIC) throw new Error('文件块格式无效');
  const hex = toHex(new Uint8Array(frame, 4, 16));
  const id = [hex.slice(0,8), hex.slice(8,12), hex.slice(12,16), hex.slice(16,20), hex.slice(20)].join('-');
  const offset = view.getFloat64(28);
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('文件块偏移无效');
  return { id, token: view.getUint32(20), index: view.getUint32(24), offset,
    hash: toHex(new Uint8Array(frame, 36, 32)), data: frame.slice(HEADER_SIZE) };
}

export interface FileOffer {
  name: string;
  mime: string;
  size: number;
  modified: number;
  fingerprint: string;
  imageMessageId?: string;
}

export function validOffer(value: unknown): value is FileOffer {
  if (!value || typeof value !== 'object') return false;
  const m = value as FileOffer;
  return typeof m.name === 'string' && m.name.length > 0 && m.name.length <= 255 &&
    typeof m.mime === 'string' && m.mime.length <= 255 &&
    Number.isSafeInteger(m.size) && m.size >= 0 && Number.isSafeInteger(m.modified) &&
    typeof m.fingerprint === 'string' && /^[0-9a-f]{64}$/.test(m.fingerprint) &&
    (m.imageMessageId === undefined || (typeof m.imageMessageId === 'string' && m.imageMessageId.length <= 128 &&
      m.mime === 'image/jpeg' && m.size <= 8 * 1024 * 1024));
}
