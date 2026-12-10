import type { ChatMessage, DeliveryState, OnlineUser, PresencePayload, Reaction, RoomConfig, RoomInfo, UserProfile } from '../types';
import { ChatDelivery } from './chatDelivery';
import { FileTransferService, type TransferView } from './fileTransferService';
import { MediaService } from './mediaService';
import { PeerManager, type PeerSnapshot } from './peerManager';
import { MqttService } from './mqttService';
import { RoomVote, type ActiveVote } from './roomVote';
import { brokerAddress } from './roomLinks';
import { iceServers, readIce, RELAY_ENABLED } from './iceSettings';
import { hasTurn, SiteRelay } from './siteRelay';

interface RoomEvents {
  connected(connected: boolean): void;
  users(users: Map<string,OnlineUser>): void;
  peers(peers: PeerSnapshot[]): void;
  config(config: RoomConfig): void;
  vote(vote: ActiveVote | null): void;
  privacy(isPublic: boolean, secret: string | undefined, config: RoomConfig): void;
  message(message: ChatMessage): void;
  delivery(id: string, state: DeliveryState): void;
  reaction(id: string, reaction: Reaction): void;
  transfers(items: TransferView[]): void;
  image(peer: string, id: string, url: string): void;
  vip(user: UserProfile): void;
  error(message: string): void;
}

export class RoomSession {
  readonly peers: PeerManager;
  readonly files: FileTransferService;
  readonly media: MediaService;
  readonly chat: ChatDelivery;
  readonly vote: RoomVote;
  private userIce = iceServers(readIce());
  private readonly siteRelay?: SiteRelay;
  private readonly mqtt: MqttService;
  private readonly sessionId = crypto.randomUUID();
  private readonly joinedAt = Date.now();
  private readonly users = new Map<string,OnlineUser>();
  private readonly sessions = new Map<string,{joinedAt:number; sessionId:string}>();
  private lastAudience: string[] = [];
  private readonly pendingImages = new Map<string, File>();
  private config?: RoomConfig;
  private heartbeat?: ReturnType<typeof setInterval>;
  private maintenance?: ReturnType<typeof setInterval>;
  private networkEvents = new AbortController();
  private connected = false;
  private subscribed = false;
  private connectionGeneration = 0;
  private rejoining = false;
  private retrySubscription?: ReturnType<typeof setTimeout>;
  private disposed = false;
  private configDenied = false;

  constructor(readonly user: UserProfile, readonly room: RoomInfo, private events: RoomEvents, private nextConfig?: RoomConfig) {
    this.mqtt = new MqttService(user.clientId, room.customBroker);
    this.mqtt.configureRoom(room.id, room.secret);
    this.peers = new PeerManager({
      roomId:room.id, localId:user.clientId, sessionId:this.sessionId, secret:room.secret, iceServers:this.userIce,
      sendSignal:(id,wire) => this.mqtt.sendSignal(id,wire),
      onOpen: id => {
        this.chat.opened(id); this.media.onOpen(id);
        this.report(this.files.peerOpened(id));
        for (const [messageId,file] of this.pendingImages) this.report(this.files.offer([file],[id],messageId));
        this.pendingImages.clear();
      },
      onClose:id => { this.chat.closed(id); this.media.onClose(id); this.files.peerClosed(id); },
      onTrack:(id,event) => this.media.onTrack(id,event),
      onBinary:(id,buffer) => { this.files.receiveBinary(id,buffer); },
      onPacket:(id,packet) => {
        if (typeof packet.type !== 'string') return;
        if (packet.type.startsWith('chat:')) this.chat.receive(id,packet);
        if (packet.type.startsWith('file:')) this.report(this.files.receivePacket(id,packet));
        if (packet.type.startsWith('call:')) this.media.receive(id,packet);
        if (packet.type.startsWith('privacy:')) this.vote.receivePeer(id,packet);
      },
      onPeers:events.peers
    });
    if (RELAY_ENABLED) this.siteRelay = new SiteRelay(servers => this.peers.updateIceServers([...this.userIce,...servers], false));
    this.media = new MediaService(user.clientId,this.peers);
    this.files = new FileTransferService({localId:user.clientId,
      roomId:[room.customBroker ? brokerAddress(room.customBroker) : 'default',room.id,room.secret?.slice(-12) ?? 'public'].join('/'),
      transport:this.peers, onChange:events.transfers,onImage:events.image,onError:events.error});
    this.chat = new ChatDelivery((id,p) => this.peers.send(id,p),events.message,events.delivery,events.reaction);
    this.vote = new RoomVote(user.clientId,{
      members:() => [...this.users.keys()], send:(id,p) => this.peers.send(id,p), publish:v => this.report(this.mqtt.sendVote(v)),
      change:events.vote, error:events.error, apply:(isPublic,secret) => {
        if (!isPublic && !room.isCustom) this.mqtt.clearPublicRoomListing(room.id);
        if (this.config) events.privacy(isPublic,secret,this.config);
      }
    });
    this.mqtt.setCallbacks({
      onConnectionChange:connected => {
        this.connectionGeneration++;
        this.connected = connected;
        this.subscribed = false;
        clearTimeout(this.retrySubscription);
        if (!connected) {
          this.rejoining = true;
          events.connected(false);
        }
      },
      onSignal:wire => { this.report(this.peers.receiveSignal(wire)); },
      onPresence:p => this.presence(p), onVote:v => this.vote.receive(v),
      onConfigUpdate:c => {
        if (c.isPublic === room.isPublic) { this.config=c; events.config(c); }
      },
      onError:message => {
        if (message.includes('密钥')) { if (this.nextConfig) return; this.configDenied=true; }
        events.error(message);
      }
    });
  }

  private report(task: Promise<unknown>) {
    void task.catch(() => { if (!this.disposed) this.events.error('操作失败，请检查连接状态后重试'); });
  }
  private payload(type: PresencePayload['type']): PresencePayload {
    return {type,user:this.user,roomId:this.room.id,sessionId:this.sessionId,joinedAt:this.joinedAt};
  }
  async start() {
    if (!hasTurn(this.userIce)) this.siteRelay?.start();
    const will = await this.mqtt.makeWill(this.payload('signal-offline'));
    if (this.disposed) return;
    if (typeof window !== 'undefined') {
      const retry = () => { if (this.subscribed) this.peers.retryAfterNetworkChange(); };
      const options = {signal:this.networkEvents.signal};
      window.addEventListener('online',retry,options);
      (navigator as Navigator & {connection?: EventTarget}).connection?.addEventListener('change',retry,options);
    }
    this.mqtt.connect(() => this.report(this.subscribe(this.connectionGeneration)),will);
    this.maintenance = setInterval(() => { this.chat.tick(); this.vote.tick(); },1000);
    this.heartbeat = setInterval(() => this.beat(),5000);
  }
  private async subscribe(generation: number) {
    const current = () => !this.disposed && this.connected && generation === this.connectionGeneration;
    try {
      await this.mqtt.joinRoom();
      if (!current()) return;
      await this.mqtt.sendPresence(this.payload('join'));
      if (!current()) return;
      this.subscribed = true;
      this.events.connected(true);
      if (this.rejoining) {
        this.rejoining = false;
        for (const id of this.targets) this.peers.retry(id);
      }
    } catch {
      if (!current()) return;
      this.events.connected(false);
      this.events.error('房间信令未就绪，请检查 Broker 的订阅与发布权限。正在重试。');
      this.retrySubscription = setTimeout(() => this.report(this.subscribe(generation)), 10000);
    }
  }
  private presence(p: PresencePayload) {
    if (this.disposed || this.configDenied) return;
    const id = p.user.clientId;
    const previous = this.sessions.get(id);
    if (previous && (p.joinedAt < previous.joinedAt ||
        (p.joinedAt === previous.joinedAt && previous.sessionId !== p.sessionId))) return;
    if (p.type === 'leave' || p.type === 'signal-offline') {
      if (this.users.get(id)?.sessionId !== p.sessionId) return;
      // A broker will only establishes loss of signaling. Keep a live data path.
      if (p.type === 'signal-offline' && this.peers.getConnection(id)?.connectionState === 'connected') return;
      this.users.delete(id); this.peers.removePeer(id,p.sessionId);
    } else {
      const fresh = this.users.get(id)?.sessionId !== p.sessionId;
      this.sessions.set(id,{joinedAt:p.joinedAt, sessionId:p.sessionId});
      this.users.set(id,{...p.user,sessionId:p.sessionId,lastSeen:Date.now()});
      if (id !== this.user.clientId) {
        this.peers.observePeer(id,p.sessionId);
        if (p.type === 'join') this.report(this.mqtt.sendPresence(this.payload('heartbeat')));
      } else if (p.sessionId === this.sessionId && !this.config && !this.configDenied) {
        // The broker delivers the retained config before echoing our post-SUBACK join.
        this.config = this.nextConfig ?? {isPublic:this.room.isPublic,topicName:this.room.topicName,createdBy:this.user.username,createdAt:this.joinedAt};
        this.nextConfig = undefined;
        this.events.config(this.config);
        this.report(this.mqtt.publishRoomConfig(this.config));
      }
      if (fresh && p.type === 'join' && p.user.vipCode) this.events.vip(p.user);
    }
    if (this.targets.length) this.lastAudience = this.targets;
    this.events.users(new Map(this.users));
  }
  private beat() {
    if (!this.connected || !this.subscribed || this.configDenied) return;
    this.report(this.mqtt.sendPresence(this.payload('heartbeat')));
    let changed = false;
    for (const [id,u] of this.users) {
      if (id !== this.user.clientId && Date.now()-u.lastSeen > 25000 && this.peers.getConnection(id)?.connectionState !== 'connected') {
        this.users.delete(id); this.peers.removePeer(id,u.sessionId); changed=true;
      }
    }
    if (changed) this.events.users(new Map(this.users));
    if (this.config?.isPublic && !this.room.isCustom) this.mqtt.updatePublicRoomListing(this.room.id,this.config.topicName,this.users.size);
  }

  get targets() { return [...this.users.keys()].filter(id => id !== this.user.clientId); }

  configureIceServers(servers: RTCIceServer[]) {
    const manualRelay = hasTurn(servers);
    if (manualRelay && !this.siteRelay) throw new Error('本站仅使用直连');
    this.peers.updateIceServers(manualRelay ? servers : [...servers,...(this.siteRelay?.servers ?? [])]);
    this.userIce = servers;
    if (manualRelay) this.siteRelay?.stop();
    else this.siteRelay?.start();
  }

  sendMessage(message: ChatMessage, image?: File) {
    const targets = this.targets.length ? this.targets : this.lastAudience;
    if (!this.chat.enqueue(message,targets)) {
      this.events.error('本地待发送队列已满，连接恢复后可继续发送。');
      return false;
    }
    if (image && targets.length) this.report(this.files.offer([image],targets,message.id));
    else if (image) this.pendingImages.set(message.id,image);
    return true;
  }
  dispose() {
    this.disposed=true;
    this.networkEvents.abort();
    this.siteRelay?.stop();
    clearInterval(this.heartbeat); clearInterval(this.maintenance); clearTimeout(this.retrySubscription);
    this.media.dispose(); this.files.dispose(); this.peers.close();
    this.pendingImages.clear();
    if (this.connected) {
      // A lost PUBACK during room exit must not keep the old MQTT client reconnecting.
      const deadline = setTimeout(() => this.mqtt.disconnect(true), 1500);
      if (this.config?.isPublic && !this.room.isCustom && !this.targets.length) this.mqtt.clearPublicRoomListing(this.room.id);
      void this.mqtt.sendPresence(this.payload('leave')).finally(() => { clearTimeout(deadline); this.mqtt.disconnect(); }).catch(() => {});
    } else this.mqtt.disconnect();
  }
}
