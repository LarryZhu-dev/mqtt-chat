import type { VotePayload } from '../types';
import { createInviteSecret, isInviteSecret } from './signalingService';

export interface ActiveVote {
  id: string; targetState: boolean; initiatorId: string; timestamp: number; votes: Map<string, boolean>;
}

interface VoteIO {
  members: () => string[];
  send: (peer: string, packet: object) => boolean;
  publish: (vote: VotePayload) => void;
  change: (vote: ActiveVote | null) => void;
  apply: (isPublic: boolean, secret?: string) => void;
  error: (message: string) => void;
}

// Exchange the next invite key only on established room DataChannels.
// MQTT coordinates the final change after every current recipient has acknowledged it.
export class RoomVote {
  active: ActiveVote | null = null;
  private prepared?: { secret?: string; members: Set<string>; ready: Set<string>; started: number };
  constructor(private local: string, private io: VoteIO) {}

  start(targetState: boolean) {
    if (this.active) return;
    this.io.publish({type:'proposal', action:'toggle_privacy', voteId:crypto.randomUUID(), targetState, initiatorId:this.local, timestamp:Date.now()});
  }
  ballot(decision: 'agree' | 'veto') {
    if (this.active) this.io.publish({type:'ballot', action:'toggle_privacy', voteId:this.active.id, voterId:this.local, decision, timestamp:Date.now()});
  }
  receive(v: VotePayload) {
    if (v.type === 'proposal') {
      if (this.active || typeof v.targetState !== 'boolean' || !this.io.members().includes(v.initiatorId!)) return;
      this.active = {id:v.voteId, initiatorId:v.initiatorId!, targetState:v.targetState, timestamp:v.timestamp!, votes:new Map()};
      this.io.change(this.active);
      return;
    }
    const vote = this.active;
    if (!vote || vote.id !== v.voteId) return;
    if (v.type === 'ballot' && this.io.members().includes(v.voterId!)) {
      if (v.decision === 'veto') { this.clear(); return; }
      if (v.decision !== 'agree') return;
      vote.votes.set(v.voterId!,true);
      this.io.change({...vote});
      if (this.io.members().every(id => vote.votes.has(id))) this.prepare();
    }
    if (v.type === 'abort' && v.initiatorId === vote.initiatorId) this.clear();
    if (v.type === 'commit' && v.initiatorId === vote.initiatorId && this.prepared) {
      const secret = this.prepared.secret;
      this.clear();
      this.io.apply(vote.targetState, secret);
    }
  }
  receivePeer(peer: string, packet: any) {
    const vote = this.active;
    if (!vote || vote.id !== packet.id) return;
    if (packet.type === 'privacy:prepare' && vote.initiatorId === peer &&
        (vote.targetState ? packet.secret === undefined : isInviteSecret(packet.secret))) {
      this.prepared = {secret:packet.secret, members:new Set(), ready:new Set(), started:Date.now()};
      this.io.send(peer, {type:'privacy:ready',id:vote.id});
    }
    if (packet.type === 'privacy:ready' && vote.initiatorId === this.local && this.prepared?.members.has(peer)) {
      this.prepared.ready.add(peer);
      this.commitIfReady();
    }
  }
  tick() {
    if (!this.active) return;
    if (this.prepared && Date.now()-this.prepared.started > 15000) { this.abort(); return; }
    if (Date.now()-this.active.timestamp >= 60000) this.prepare();
    if (Date.now()-this.active.timestamp > 85000) this.clear();
  }
  private prepare() {
    const vote = this.active;
    if (!vote || vote.initiatorId !== this.local || this.prepared) return;
    const members = new Set(this.io.members().filter(id => id !== this.local));
    const secret = vote.targetState ? undefined : createInviteSecret();
    this.prepared = {secret,members,ready:new Set(),started:Date.now()};
    for (const id of members) {
      if (!this.io.send(id,{type:'privacy:prepare', id:vote.id, secret})) { this.abort(); return; }
    }
    this.commitIfReady();
  }
  private commitIfReady() {
    const p = this.prepared;
    if (!p || !this.active || p.ready.size !== p.members.size) return;
    if (this.io.members().some(id => id !== this.local && !p.members.has(id))) { this.abort(); return; }
    this.io.publish({type:'commit', action:'toggle_privacy',voteId:this.active.id,initiatorId:this.local,timestamp:Date.now()});
  }
  private abort() {
    if (this.active?.initiatorId === this.local) this.io.publish({type:'abort',action:'toggle_privacy',voteId:this.active.id,initiatorId:this.local,timestamp:Date.now()});
    this.clear();
    this.io.error('成员连接发生变化，隐私设置未切换。请在成员连接后重新投票。');
  }
  private clear() { this.active=null; this.prepared=undefined; this.io.change(null); }
}
