import type { BrokerConfig, RoomInfo } from '../types';
import { createInviteSecret, isInviteSecret } from './signalingService';

export function brokerAddress(config: BrokerConfig): string {
  const host = config.host.trim();
  if (!/^(?:[a-z\d.-]+|\[[a-f\d:]+\])$/i.test(host) || !Number.isInteger(config.port) ||
      config.port < 1 || config.port > 65535 || !/^\/[\w/.-]*$/.test(config.path)) {
    throw new Error('Broker 地址、端口或路径无效');
  }
  return `wss://${host}:${config.port}${config.path}`;
}

export function readInvite(url: URL) {
  const roomId = url.searchParams.get('room');
  if (!roomId) return null;
  if (!/^[a-z\d]{1,32}$/i.test(roomId)) throw new Error('邀请中的房间 ID 无效');
  const fragment = new URLSearchParams(url.hash.slice(1));
  const secret = fragment.get('key') ?? undefined;
  if (secret !== undefined && !isInviteSecret(secret)) throw new Error('邀请密钥不完整，请重新复制邀请链接');
  let broker: BrokerConfig | undefined;
  const encoded = url.searchParams.get('b');
  if (encoded) {
    const {host, port, path} = JSON.parse(atob(encoded));
    broker = { host, port, path };
    brokerAddress(broker);
  }
  return { roomId, broker, secret };
}

export function roomUrl(room: RoomInfo, base = location.href): URL {
  const url = new URL(base);
  url.search = '';
  url.hash = '';
  url.searchParams.set('room', room.id);
  if (room.customBroker) {
    const {host, port, path} = room.customBroker;
    url.searchParams.set('b', btoa(JSON.stringify({host, port, path})));
  }
  if (room.secret) url.hash = new URLSearchParams({key: room.secret}).toString();
  return url;
}

export function newRoomSecret(isPublic: boolean) {
  return isPublic ? undefined : createInviteSecret();
}

export function tabClientId() {
  const navigation = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
  const key = 'mqtt-chat.client-id';
  const stored = sessionStorage.getItem(key);
  // A duplicated tab can inherit sessionStorage. Reuse identity only on a reload.
  if (navigation?.type === 'reload' && stored) return stored;
  const id = 'web_' + crypto.randomUUID();
  sessionStorage.setItem(key, id);
  return id;
}
