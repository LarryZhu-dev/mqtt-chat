import mqtt from 'mqtt';
import type { BrokerConfig, PresencePayload, PublicRoomPayload, RoomConfig, VotePayload } from '../types';
import { brokerAddress } from './roomLinks';
import { RoomControl } from './roomControl';

const DEFAULT_BROKER = 'wss://broker.emqx.io:8084/mqtt';
const validId = (id: unknown) => typeof id === 'string' && /^[\w-]{1,100}$/.test(id);
type Callbacks = {
  onSignal: (wire: unknown) => void;
  onPresence: (presence: PresencePayload) => void;
  onVote: (vote: VotePayload) => void;
  onConfigUpdate: (config: RoomConfig) => void;
  onRoomListUpdate: (room: PublicRoomPayload) => void;
  onConnectionChange: (online: boolean) => void;
  onError: (message: string) => void;
};

export class MqttService {
  private client?: mqtt.MqttClient;
  private callbacks: Partial<Callbacks> = {};
  private root = '';
  private control = new RoomControl('');
  private readChain = Promise.resolve();
  private disposed = false;
  private pendingReads = 0;
  constructor(readonly clientId: string, private broker?: BrokerConfig | null) {}

  setCallbacks(callbacks: Partial<Callbacks>) { this.callbacks = callbacks; }

  connect(onConnected: () => void, will?: {topic: string, payload: string}) {
    if (this.disposed) return;
    this.client = mqtt.connect(this.broker ? brokerAddress(this.broker) : DEFAULT_BROKER, {
      clientId: this.root ? crypto.randomUUID() : this.clientId, clean: true, keepalive: 30, protocolVersion: 5,
      connectTimeout: 10000, reconnectPeriod: 2000, resubscribe: false, queueQoSZero: false,
      username: this.broker?.username || undefined, password: this.broker?.password || undefined,
      properties: {sessionExpiryInterval: 0, maximumPacketSize: 320 * 1024},
      will: will && {...will, qos: 0, retain: false}
    });
    this.client.on('connect', () => {
      if (this.disposed) return;
      this.callbacks.onConnectionChange?.(true);
      onConnected();
    });
    this.client.on('close', () => this.callbacks.onConnectionChange?.(false));
    this.client.on('error', error => {
      const code = Number((error as Error & {code?:number}).code);
      this.callbacks.onError?.([4,5,134,135].includes(code)
        ? 'Broker 拒绝认证，请检查用户名、密码和访问权限'
        : 'MQTT 连接失败，请检查 Broker 地址、凭据或网络');
    });
    this.client.on('message', (topic, payload, packet) => {
      if (payload.length > 320 * 1024 || this.disposed || this.pendingReads >= 256) return;
      const isSignal = topic === this.root + '/signal/' + this.clientId;
      if (packet.retain && (isSignal || topic.endsWith('/presence') || topic.endsWith('/vote'))) return;
      this.pendingReads++;
      this.readChain = this.readChain.then(async () => {
        if (this.disposed) return;
        if (/^darkmqtt\/lobby\/[a-z\d]{1,32}$/i.test(topic)) {
          const roomId = topic.split('/')[2];
          const data = payload.length ? JSON.parse(payload.toString()) : {roomId, topicName:'', userCount:0};
          if (data.roomId === roomId && typeof data.topicName === 'string' && Number.isInteger(data.userCount)) this.callbacks.onRoomListUpdate?.(data);
          return;
        }
        if (!this.root || !topic.startsWith(this.root + '/')) return;
        const wire = JSON.parse(payload.toString());
        if (isSignal) { this.callbacks.onSignal?.(wire); return; }
        let data;
        try { data = await this.control.open(topic, wire); }
        catch {
          if (topic === this.root + '/config') this.callbacks.onError?.('房间密钥不匹配，请使用完整邀请链接');
          return;
        }
        if (this.disposed || !data) return;
        if (topic === this.root + '/presence' && this.root.endsWith('/' + data.roomId) &&
            ['join','leave','heartbeat','signal-offline'].includes(data.type) && validId(data.sessionId) && Number.isFinite(data.joinedAt) &&
            validId(data.user?.clientId) && typeof data.user.username === 'string' && data.user.username.length <= 128 &&
            (data.user.avatarBase64 == null || typeof data.user.avatarBase64 === 'string') &&
            (data.user.avatarColor == null || typeof data.user.avatarColor === 'string')) this.callbacks.onPresence?.(data);
        if (topic === this.root + '/config' && typeof data.isPublic === 'boolean' && typeof data.topicName === 'string' &&
            typeof data.createdBy === 'string' && Number.isFinite(data.createdAt)) this.callbacks.onConfigUpdate?.(data);
        if (topic === this.root + '/vote' && data.action === 'toggle_privacy' && validId(data.voteId) &&
            Number.isFinite(data.timestamp) && Math.abs(Date.now()-data.timestamp) <= 70000) this.callbacks.onVote?.(data);
      }).catch(() => {}).finally(() => { this.pendingReads--; });
    });
  }

  configureRoom(roomId: string, secret?: string) {
    this.root = 'darkmqtt/room/' + roomId;
    this.control = new RoomControl(roomId, secret);
  }

  makeWill(payload: PresencePayload) {
    const topic = this.root + '/presence';
    return this.control.seal(topic, payload).then(wire => ({topic, payload:wire}));
  }

  async joinRoom() {
    if (!this.client?.connected) throw new Error('MQTT 尚未连接');
    const topics = ['presence','config','vote','signal/' + this.clientId].map(s => this.root + '/' + s);
    const grants = await this.client.subscribeAsync(topics, {qos:1});
    if (!grants.length || grants.some(g => g.qos > 2)) throw new Error('Broker 拒绝订阅房间');
  }

  private async publishControl(suffix: string, payload: object, retain = false) {
    const topic = this.root + '/' + suffix;
    const data = await this.control.seal(topic, payload);
    if (!this.client?.connected || this.disposed) return;
    await this.client.publishAsync(topic, data, {retain, qos:1, properties:retain ? {} : {messageExpiryInterval:60}});
  }
  sendPresence(payload: PresencePayload) { return this.publishControl('presence', payload); }
  publishRoomConfig(config: RoomConfig) { return this.publishControl('config', config, true); }
  sendVote(payload: VotePayload) { return this.publishControl('vote', payload); }

  async sendSignal(target: string, wire: unknown): Promise<void> {
    if (!validId(target)) throw new Error('信令目标无效');
    if (!this.client?.connected || this.disposed) throw new Error('MQTT 信令未连接');
    await this.client.publishAsync(this.root + '/signal/' + target, JSON.stringify(wire),
      {qos:1, retain:false, properties:{messageExpiryInterval:30}});
  }

  subscribeToLobby() { this.client?.subscribe('darkmqtt/lobby/+'); }
  updatePublicRoomListing(roomId: string, topicName: string, userCount: number) {
    this.client?.publish('darkmqtt/lobby/' + roomId, JSON.stringify({roomId, topicName, userCount}), {retain:true, properties:{messageExpiryInterval:15}});
  }
  clearPublicRoomListing(roomId: string) { this.client?.publish('darkmqtt/lobby/' + roomId, '', {retain:true}); }
  disconnect(force = false) {
    if (this.disposed) return;
    this.disposed = true;
    this.callbacks = {};
    this.client?.end(force || !this.client.connected);
  }
}


export function testBroker(config: BrokerConfig, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const probe = new MqttService('probe_' + crypto.randomUUID(),config);
    const finish = (error?: string) => {
      clearTimeout(timeout);
      signal.removeEventListener('abort',abort);
      probe.disconnect(true);
      if (error) reject(new Error(error)); else resolve();
    };
    const abort = () => finish('已取消连接测试');
    const timeout = setTimeout(() => finish('连接超时，请检查 Broker 地址或网络'),10000);
    signal.addEventListener('abort',abort,{once:true});
    probe.setCallbacks({onError:finish});
    if (signal.aborted) { abort(); return; }
    try { probe.connect(() => finish()); } catch { finish('Broker 地址或路径无效'); }
  });
}
