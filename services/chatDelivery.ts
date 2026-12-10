import type { ChatMessage, DeliveryState, Reaction } from '../types';

interface Recipient { attempts: number; lastAttempt: number; state: DeliveryState }
interface Pending { message: ChatMessage; targets: Map<string, Recipient>; state: DeliveryState }
const recipient = (): Recipient => ({attempts:0, lastAttempt:0, state:'waiting'});

export class ChatDelivery {
  private pending = new Map<string, Pending>();
  private seen = new Set<string>();
  private online = new Set<string>();

  constructor(private send: (id: string, packet: object) => boolean,
    private onMessage: (message: ChatMessage) => void,
    private onState: (id: string, status: DeliveryState) => void,
    private onReaction: (id: string, reaction: Reaction) => void) {}

  enqueue(message: ChatMessage, targets: string[]) {
    const {imageUrl, senderAvatar, delivery, ...wire} = message;
    if (this.pending.size >= 512) return false;
    this.onMessage({...message, delivery:'waiting'});
    const item: Pending = {message:wire, targets:new Map(targets.map(id => [id, recipient()])), state:'waiting'};
    this.pending.set(message.id, item);
    this.flush(item);
    return true;
  }

  opened(id: string) {
    this.online.add(id);
    for (const item of this.pending.values()) {
      if (!item.targets.size || (item.targets.has(id) && item.targets.get(id)!.state !== 'delivered')) item.targets.set(id, recipient());
      this.flush(item);
    }
  }
  closed(id: string) {
    this.online.delete(id);
    for (const item of this.pending.values()) {
      const target = item.targets.get(id);
      if (target && target.state !== 'delivered') {
        Object.assign(target, recipient());
        this.aggregate(item);
      }
    }
  }
  retry(id: string) {
    const item = this.pending.get(id);
    if (!item) return;
    for (const target of item.targets.values()) if (target.state === 'failed') Object.assign(target, recipient());
    this.flush(item);
  }
  tick() { for (const item of this.pending.values()) this.flush(item); }
  private flush(item: Pending) {
    for (const [id,target] of item.targets) {
      if (!this.online.has(id) || target.state === 'delivered' || target.state === 'failed') continue;
      if (target.lastAttempt && Date.now() - target.lastAttempt < 8000) continue;
      if (target.attempts >= 3) { target.state = 'failed'; continue; }
      target.state = 'sending';
      this.aggregate(item);
      target.lastAttempt = Date.now();
      target.attempts++;
      target.state = this.send(id, {type:'chat:message', message:item.message}) ? 'sent' : 'waiting';
    }
    this.aggregate(item);
  }
  private aggregate(item: Pending) {
    const states = [...item.targets.values()].map(t => t.state);
    const next = states.length && states.every(s => s === 'delivered') ? 'delivered' :
      (['failed','sending','waiting','sent'] as const).find(s => states.includes(s)) ?? 'waiting';
    if (next !== item.state) { item.state = next; this.onState(item.message.id, next); }
    if (next === 'delivered') this.pending.delete(item.message.id);
  }

  receive(peer: string, packet: any) {
    if (packet.type === 'chat:ack') {
      const item = this.pending.get(packet.id);
      const target = item?.targets.get(peer);
      if (item && target && target.attempts) { target.state = 'delivered'; this.aggregate(item); }
      return;
    }
    if (packet.type === 'chat:reaction') {
      const r = packet.reaction;
      if (typeof packet.id === 'string' && r?.fromClientId === peer && typeof r.emoji === 'string' &&
          r.emoji.length <= 24 && typeof r.fromUsername === 'string' && r.fromUsername.length <= 128 && Number.isFinite(r.timestamp))
        this.onReaction(packet.id, {emoji:r.emoji,fromClientId:peer,fromUsername:r.fromUsername,timestamp:r.timestamp});
      return;
    }
    const m = packet.message;
    if (packet.type !== 'chat:message' || !m || !['text','image','mixed'].includes(m.type) || m.senderId !== peer ||
        typeof m.id !== 'string' || !/^[\w-]{1,80}$/.test(m.id) || !Number.isFinite(m.timestamp) ||
        typeof m.content !== 'string' || m.content.length > 8000 || typeof m.senderUsername !== 'string' || m.senderUsername.length > 128) return;
    const key = peer + '/' + m.id;
    if (!this.seen.has(key)) {
      const r = m.replyToSummary;
      this.onMessage({id:m.id, type:m.type, content:m.content, timestamp:m.timestamp, senderId:peer, senderUsername:m.senderUsername,
        replyToId:typeof m.replyToId === 'string' ? m.replyToId : undefined,
        replyToSummary:r && typeof r.username === 'string' && typeof r.content === 'string' ? {username:r.username,content:r.content} : undefined, reactions:{}});
      this.seen.add(key);
      if (this.seen.size > 8192) this.seen.delete(this.seen.values().next().value!);
    }
    this.send(peer, {type:'chat:ack',id:m.id});
  }

  react(id: string, reaction: Reaction) {
    this.onReaction(id, reaction);
    for (const peer of this.online) this.send(peer, {type:'chat:reaction',id,reaction});
  }
}
