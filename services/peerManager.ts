import {
  isPeerId, isRecord, isSessionId, SignalCodec, SIGNAL_TTL_MS, signalIsFresh, validSignalEnvelope,
  type Signal, type SignalType
} from './signalingService.ts';
import { PeerSignalClock } from './peerSignalClock.ts';
import { describeIceChecks, describeChatTransport, selectedCandidatePair } from './iceChecks.ts';
import { addressFamily, candidateFragment, fragments, IcePathEvidence, observedDirectPaths } from './icePathEvidence.ts';
import { additionalIceCandidates } from './sdpIceCandidates.ts';
export { observedDirectPaths } from './icePathEvidence.ts';

export type PeerState = 'Connecting' | 'Connected' | 'Disconnected' | 'Failed' |
  'IPv6 P2P Direct' | 'IPv4 P2P Direct' | 'TURN Relay';
export interface PeerSnapshot {
  id: string;
  state: PeerState;
  protocol: string;
  open: boolean;
  detail: string;
  localDirectPaths?: string;
  remoteDirectPaths?: string;
  iceChecks?: string;
  chatTransport?: string;
}
export interface PeerManagerOptions {
  roomId: string;
  localId: string;
  sessionId: string;
  secret?: string;
  iceServers: RTCIceServer[];
  sendSignal: (target: string, wire: unknown) => void | Promise<void>;
  onPacket?: (peer: string, packet: Record<string, any>) => void;
  onBinary?: (peer: string, buffer: ArrayBuffer) => void;
  onOpen?: (peer: string) => void;
  onClose?: (peer: string) => void;
  onTrack?: (peer: string, event: RTCTrackEvent) => void;
  onPeers?: (peers: PeerSnapshot[]) => void;
}

interface Peer {
  clock: PeerSignalClock;
  id: string;
  session: string;
  epoch: number;
  awaitingGeneration: boolean;
  connectionId: string;
  pc: RTCPeerConnection;
  channel?: RTCDataChannel;
  ready: boolean;
  open: boolean;
  snapshot: PeerSnapshot;
  inbound: Promise<void>;
  outbound: Promise<void>;
  candidates: RTCIceCandidateInit[];
  seen: Map<string, number>;
  offers: Set<string>;
  localOffer?: string;
  publishedDescription?: {type:'offer'|'answer'; id:string; sdp:string; checkpointed:boolean; complete:boolean};
  acceptedDescription?: {type:'offer'|'answer'; id:string; applied:Set<string>};
  makingOffer: boolean;
  deadline: number;
  furthestStage: Stage;
  attempts: number;
  candidateError?: number;
  pendingSends: number;
  readingStats: boolean;
  localEvidence: IcePathEvidence;
  remoteEvidence: IcePathEvidence;
  lastChecks?: {localGeneration:string; remoteGeneration:string; description:string};
}

const MAX_FRAME = 64 * 1024;
const BUFFER_LIMIT = 512 * 1024;
const CONNECT_TIMEOUT = 25_000;
const MAX_RETRIES = 3;
const WAIT_FOR_PEER = '正在联系对方设备';

enum Stage { Handshake, PrepareOffer, AwaitAnswer, Candidates, Checking, IceConnected, TransportConnected }

function negotiationStage(p: Peer): Stage {
  const pc = p.pc;
  if (!p.ready) return Stage.Handshake;
  if (pc.signalingState === 'have-local-offer' || pc.signalingState === 'have-remote-offer') return Stage.AwaitAnswer;
  if (pc.connectionState === 'connected') return Stage.TransportConnected;
  if (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') return Stage.IceConnected;
  if (pc.iceConnectionState === 'checking') return Stage.Checking;
  return pc.remoteDescription ? Stage.Candidates : Stage.PrepareOffer;
}

/** Only a transport-selected pair (or Firefox's explicit selected flag) identifies the active route. */
export function selectedRoute(stats: RTCStatsReport): Pick<PeerSnapshot, 'state' | 'protocol' | 'detail'> {
  const pair = selectedCandidatePair(stats);
  const local = pair && stats.get(pair.localCandidateId);
  const remote = pair && stats.get(pair.remoteCandidateId);
  const protocol = String(local?.protocol || remote?.protocol || '').toUpperCase();
  if (local?.candidateType === 'relay' || remote?.candidateType === 'relay') {
    const relay = local?.relayProtocol || remote?.relayProtocol;
    return { state: 'TURN Relay', protocol, detail: relay ? 'TURN ' + String(relay).toUpperCase() : '通过 TURN 转发' };
  }
  const direct = (candidate: any) => ['host', 'srflx', 'prflx'].includes(candidate?.candidateType);
  if (direct(local) && direct(remote)) {
    const localFamily = addressFamily(local.address ?? local.ip);
    const remoteFamily = addressFamily(remote.address ?? remote.ip);
    if (localFamily && localFamily === remoteFamily) {
      const types = [local.candidateType,remote.candidateType];
      const detail = types.includes('srflx') ? '选中的直连路径使用了 STUN 映射' :
        types.includes('prflx') ? '选中的直连路径使用了连通检查发现的地址' : '双方使用设备接口地址直连';
      return { state: localFamily === 6 ? 'IPv6 P2P Direct' : 'IPv4 P2P Direct', protocol, detail };
    }
    return { state: 'Connected', protocol, detail: '已直连，浏览器未报告明确的 IP 版本' };
  }
  return { state: 'Connected', protocol, detail: '数据通道已连接，候选路径统计不可用' };
}

function waitForBuffer(channel: RTCDataChannel): Promise<void> {
  return new Promise((resolve, reject) => {
    const finish = (error?: Error) => {
      clearTimeout(timer);
      channel.removeEventListener('bufferedamountlow', ready);
      channel.removeEventListener('close', closed);
      channel.removeEventListener('error', closed);
      error ? reject(error) : resolve();
    };
    const ready = () => finish();
    const closed = () => finish(new Error('数据通道已关闭'));
    const timer = setTimeout(() => finish(new Error('等待数据通道可写时超时')), 15_000);
    channel.addEventListener('bufferedamountlow', ready);
    channel.addEventListener('close', closed);
    channel.addEventListener('error', closed);
    if (channel.readyState !== 'open') closed();
    else if (channel.bufferedAmount <= channel.bufferedAmountLowThreshold) ready();
  });
}

export class PeerManager {
  private options: PeerManagerOptions;
  private codec: SignalCodec;
  private peers = new Map<string, Peer>();
  private creationFailures = new Map<string, string>();
  private retired = new Map<string, number>();
  private departed = new Map<string, { epoch: number; until: number }>();
  private timer: ReturnType<typeof setInterval>;
  private closed = false;
  private decoding = 0;
  constructor(options: PeerManagerOptions) {
    this.options = options;
    this.codec = new SignalCodec(options.roomId, options.secret);
    this.timer = setInterval(() => this.tick(), 3000);
  }
  private current(p: Peer) { return !this.closed && this.peers.get(p.id) === p; }
  private leader(id: string) { return this.options.localId < id; }
  private prefix(id: string, session: string) {
    return (this.leader(id) ? [this.options.sessionId, session] : [session, this.options.sessionId]).join('.') + '.';
  }
  private changed() {
    const snapshots = [...this.peers.values()].map(p => ({ ...p.snapshot }));
    for (const id of this.creationFailures.keys()) snapshots.push({
      id, state: 'Failed', protocol: '', open: false, detail: '浏览器无法初始化 WebRTC 或使用当前连接服务'
    });
    this.options.onPeers?.(snapshots);
  }
  private status(p: Peer, state: PeerState, detail = '', protocol = '') {
    if (!this.current(p)) return;
    if (p.snapshot.state === state && p.snapshot.detail === detail && p.snapshot.protocol === protocol && p.snapshot.open === p.open) return;
    p.snapshot = { ...p.snapshot, open: p.open, state, detail, protocol };
    this.changed();
  }
  private enqueue(p: Peer, operation: () => Promise<void>) {
    p.inbound = p.inbound.then(async () => {
      if (this.current(p)) await operation();
    }).catch(() => {
      this.progress(p, '处理协商信令失败，等待重试');
    });
    return p.inbound;
  }
  private emit(p: Peer, type: SignalType, payload: Signal['payload']) {
    const now = Date.now();
    const signal: Signal = {
      protocolVersion: 1, roomId: this.options.roomId, fromClientId: this.options.localId,
      toClientId: p.id, sessionId: this.options.sessionId, toSessionId: p.session,
      connectionId: p.connectionId, messageId: crypto.randomUUID(), timestamp: now,
      expiresAt: now + SIGNAL_TTL_MS, type, payload
    };
    const failed = () => this.progress(p, '信令发送失败，等待重试');
    p.outbound = p.outbound.then(async () => {
      const wire = await this.codec.seal(signal);
      if ((type === 'leave' || this.current(p)) && signal.expiresAt > Date.now()) {
        // Publish in order, without making later candidates wait for an earlier PUBACK.
        void Promise.resolve(this.options.sendSignal(p.id, wire)).catch(failed);
      }
    }).catch(failed);
  }

  private handshake(p: Peer) {
    this.emit(p, 'status', { state: p.awaitingGeneration ? 'reset' : 'hello' });
  }

  observePeer(id: string, session: string) {
    if (this.closed || id === this.options.localId || !isPeerId(id) || !isSessionId(session)) return;
    let p = this.peers.get(id);
    if (p?.session === session || this.creationFailures.get(id) === session || this.retired.has(id + '.' + session)) return;
    this.creationFailures.delete(id);
    if (p) {
      this.retired.set(id + '.' + p.session, Date.now() + SIGNAL_TTL_MS * 2);
      this.removePeer(id, p.session);
    }
    const last = this.departed.get(id + '.' + session);
    const epoch = last ? last.epoch + (this.leader(id) ? 1 : 0) : 0;
    p = this.create(id, session, epoch, 0);
    if (!p) return;
    p.awaitingGeneration = !!last && !this.leader(id);
    this.handshake(p);
  }

  private create(id: string, session: string, epoch: number, attempts: number, clock = new PeerSignalClock()): Peer | undefined {
    let pc: RTCPeerConnection;
    try {
      pc = new RTCPeerConnection({ iceServers: this.options.iceServers, bundlePolicy: 'max-bundle' });
    } catch {
      this.creationFailures.set(id, session);
      if (epoch > 0) {
        // Retrying creation must still agree with the remote peer's connection generation.
        const lastEpoch = this.leader(id) ? epoch - 1 : epoch;
        this.departed.set(id + '.' + session, { epoch: lastEpoch, until: Date.now() + 5 * 60_000 });
      }
      this.changed();
      return;
    }
    const p: Peer = {
      id, session, epoch, attempts, pc, clock, connectionId: this.prefix(id, session) + epoch,
      snapshot: { id, state: 'Connecting', detail: attempts ? `第 ${attempts} 次重试 · ${WAIT_FOR_PEER}` : WAIT_FOR_PEER, protocol: '', open: false },
      ready: false, open: false, makingOffer: false, readingStats: false, awaitingGeneration: false,
      inbound: Promise.resolve(), outbound: Promise.resolve(), candidates: [],
      localEvidence:new IcePathEvidence(), remoteEvidence:new IcePathEvidence(),
      seen: new Map(), offers: new Set(), deadline: Date.now() + CONNECT_TIMEOUT, furthestStage: Stage.Handshake, pendingSends: 0
    };
    this.peers.set(id, p);
    pc.onicecandidate = event => {
      if (!this.current(p) || !event.candidate?.candidate) return;
      const {candidate, sdpMid, sdpMLineIndex, usernameFragment} = event.candidate;
      this.emit(p, 'candidate', {candidate,sdpMid,sdpMLineIndex,usernameFragment});
      p.localEvidence.observeDescription(pc.localDescription?.sdp);
      p.localEvidence.observeLine(candidate, usernameFragment);
      this.publishPaths(p);
    };
    pc.onicecandidateerror = event => { p.candidateError = event.errorCode; };
    pc.onnegotiationneeded = () => { void this.enqueue(p, () => this.offer(p)); };
    pc.ondatachannel = event => {
      if (!this.current(p) || this.leader(id) || event.channel.label !== 'room' || p.channel) {
        event.channel.close();
        return;
      }
      this.attach(p, event.channel);
    };
    pc.ontrack = event => { if (this.current(p)) this.options.onTrack?.(id, event); };
    pc.oniceconnectionstatechange = pc.onconnectionstatechange = () => {
      if (!this.current(p)) return;
      if (pc.connectionState === 'failed' || pc.iceConnectionState === 'failed') {
        this.markDown(p, 'Failed', this.failureDetail(p), 1500);
      } else if (pc.connectionState === 'disconnected' || pc.iceConnectionState === 'disconnected') {
        this.markDown(p, 'Disconnected', '网络路径中断，等待 ICE 恢复', 9000);
      } else if (p.channel?.readyState === 'open' && pc.connectionState === 'connected') {
        this.markUp(p);
      } else this.progress(p);
    };
    pc.onsignalingstatechange = () => this.progress(p);
    pc.onicegatheringstatechange = () => {
      this.progress(p);
      if (pc.iceGatheringState === 'complete') void this.enqueue(p, async () => {
        if (pc.iceGatheringState === 'complete') this.publishCandidateUpdate(p,true);
      });
    };
    this.changed();
    return p;
  }

  private progress(p: Peer, detail?: string) {
    if (!this.current(p)) return;
    p.localEvidence.observeDescription(p.pc.localDescription?.sdp);
    p.remoteEvidence.observeDescription(p.pc.remoteDescription?.sdp);
    this.publishPaths(p);
    if (p.open || !Number.isFinite(p.deadline)) return;
    const pc = p.pc;
    if (!detail) {
      if (['failed','disconnected','closed'].includes(pc.connectionState) ||
          ['failed','disconnected','closed'].includes(pc.iceConnectionState)) return;
      const stage = negotiationStage(p);
      // A new stage gets its own time budget. Repeated signals and fluctuating ICE states cannot extend it indefinitely.
      if (stage > p.furthestStage) {
        p.furthestStage = stage;
        p.deadline = Date.now() + CONNECT_TIMEOUT;
      }
      switch (stage) {
        case Stage.Handshake: detail = WAIT_FOR_PEER; break;
        case Stage.PrepareOffer: detail = this.leader(p.id) ? '正在向对方发起连接' : '等待对方发起连接'; break;
        case Stage.AwaitAnswer: detail = pc.signalingState === 'have-local-offer' ? '等待对方设备回应' : '正在回应对方的连接请求'; break;
        case Stage.Candidates: detail = pc.iceGatheringState === 'gathering' ? '正在寻找可用线路' : '已联系到对方，正在寻找线路'; break;
        case Stage.Checking: detail = '正在测试双方之间的线路'; break;
        case Stage.IceConnected: detail = '线路已接通，正在建立加密连接'; break;
        case Stage.TransportConnected: detail = '加密连接已建立，正在打开聊天通道'; break;
      }
    }
    this.status(p, 'Connecting', p.attempts ? `第 ${p.attempts} 次重试 · ${detail}` : detail);
  }

  private failureDetail(p: Peer) {
    if (!p.ready && p.clock.awaitingFirstSample)
      return '对方信令的时间超出有效范围，未能完成校时。请刷新双方页面，并检查设备的自动日期与时间';
    if (!p.ready) return '联系对方超时，请确认对方仍在房间';
    if (p.pc.signalingState === 'have-local-offer') return '对方设备没有回应连接请求，请重试';
    if (!p.pc.remoteDescription) return '双方还未完成连接信息交换，请重试';
    const dtls = p.pc.sctp?.transport?.state;
    if (dtls === 'failed') return '加密连接建立失败，聊天通道未能打开';
    if (['connected','completed'].includes(p.pc.iceConnectionState)) {
      if (dtls === 'connecting') return '线路已接通，但建立加密连接超时';
      if (dtls === 'connected' && p.pc.sctp?.state !== 'connected') return '加密连接已建立，但数据传输连接未就绪';
      return '线路已接通，但聊天通道未能打开，请重试';
    }
    const error = p.candidateError ? '（ICE ' + p.candidateError + '）' : '';
    const relay = this.options.iceServers.some(server => [server.urls].flat().some(url => /^turns?:/i.test(url)));
    return (relay ? '已联系到对方，但当前网络没有接通直连或备用线路' : '已联系到对方，但无法直连，当前没有可用的备用线路') + error;
  }
  private markUp(p: Peer) {
    if (!this.current(p) || p.open) return;
    p.open = true;
    p.attempts = 0;
    p.deadline = Infinity;
    this.status(p, 'Connected', '正在读取候选路径统计');
    this.options.onOpen?.(p.id);
    void this.stats(p);
  }
  private markDown(p: Peer, state: 'Disconnected' | 'Failed', detail: string, retryDelay: number) {
    if (!p.open && !Number.isFinite(p.deadline)) return;
    const wasOpen = p.open;
    p.open = false;
    p.deadline = Math.min(p.deadline, Date.now() + retryDelay);
    this.status(p, state, detail);
    this.publishPaths(p);
    void this.stats(p);
    if (wasOpen) this.options.onClose?.(p.id);
  }

  private attach(p: Peer, channel: RTCDataChannel) {
    p.channel = channel;
    channel.binaryType = 'arraybuffer';
    channel.bufferedAmountLowThreshold = BUFFER_LIMIT / 2;
    channel.onopen = () => this.markUp(p);
    channel.onclose = channel.onerror = () => {
      if (!this.current(p)) return;
      this.markDown(p, 'Disconnected', '数据通道已关闭，等待重连', 1500);
    };
    channel.onmessage = event => {
      if (!this.current(p)) return;
      if (event.data instanceof ArrayBuffer) {
        if (event.data.byteLength <= MAX_FRAME) this.options.onBinary?.(p.id, event.data);
      } else if (typeof event.data === 'string' && event.data.length <= MAX_FRAME) {
        let packet: unknown;
        try { packet = JSON.parse(event.data); } catch { return; }
        if (isRecord(packet)) this.options.onPacket?.(p.id, packet);
      }
    };
    if (channel.readyState === 'open') this.markUp(p);
  }

  private async offer(p: Peer) {
    if (!p.ready || p.pc.signalingState !== 'stable') return;
    p.makingOffer = true;
    try {
      await p.pc.setLocalDescription();
      if (!this.current(p) || p.pc.localDescription?.type !== 'offer') return;
      p.localOffer = crypto.randomUUID();
      this.publishDescription(p,p.localOffer);
      this.progress(p);
    } finally { p.makingOffer = false; }
  }

  private publishDescription(p: Peer, id: string) {
    const description = p.pc.localDescription;
    if (!description || (description.type !== 'offer' && description.type !== 'answer')) return;
    const previous = p.publishedDescription;
    const checkpointed = previous?.type === description.type && previous.id === id && previous.checkpointed;
    p.publishedDescription = {type:description.type,id,sdp:description.sdp,checkpointed,complete:p.pc.iceGatheringState === 'complete'};
    this.emit(p,description.type,{negotiationId:id,sdp:description.sdp});
  }

  private publishCandidateUpdate(p: Peer, complete: boolean) {
    const previous = p.publishedDescription, current = p.pc.localDescription;
    if (p.open || !previous || previous.complete || (!complete && previous.checkpointed) ||
        !current || current.type !== previous.type || current.sdp === previous.sdp) return;
    // A new local offer may be in flight. Never relabel a different SDP revision with the earlier negotiation ID.
    const origin = (sdp:string) => /^o=[^\r\n]+/m.exec(sdp)?.[0];
    if (origin(current.sdp) !== origin(previous.sdp)) return;
    const additions = additionalIceCandidates(previous.sdp,current.sdp);
    if (!additions.some(c => complete || c.candidate)) return;
    if (!complete) previous.checkpointed = true;
    this.publishDescription(p,previous.id);
  }

  async receiveSignal(wire: unknown) {
    if (this.closed || this.decoding >= 128) return;
    this.decoding++;
    let signal: unknown;
    try { signal = await this.codec.open(wire); }
    finally { this.decoding--; }
    if (!validSignalEnvelope(signal, this.options.roomId, this.options.localId, this.options.sessionId)) return;
    let p = this.peers.get(signal.fromClientId);
    if (!p || signal.sessionId !== p.session) return;
    const prefix = this.prefix(p.id, p.session);
    if (!signal.connectionId.startsWith(prefix)) return;
    const suffix = signal.connectionId.slice(prefix.length);
    const epoch = Number(suffix);
    if (!Number.isSafeInteger(epoch) || epoch < 0 || String(epoch) !== suffix) return;

    // Clock messages may cross a connection generation, never a room or peer session.
    // They cannot mutate the RTC transport or refresh an existing signal's timestamp.
    if (signal.type === 'clock-request') {
      const nonce = signal.payload.nonce as string;
      if (p.clock.shouldReply(nonce)) this.emit(p, 'clock-response', {nonce});
      return;
    }
    if (signal.type === 'clock-response') {
      const nonce = signal.payload.nonce as string;
      if (p.clock.accept(nonce, signal.timestamp, signal.expiresAt)) {
        this.emit(p, 'status', {state:p.awaitingGeneration ? 'reset' : 'hello', resendDescription:true});
      }
      return;
    }
    const peerNow = p.clock.now();
    if (!signalIsFresh(signal, peerNow)) {
      const nonce = p.clock.request();
      if (nonce) {
        this.progress(p,'正在核对两台设备的信令时间');
        this.emit(p,'clock-request',{nonce});
      }
      return;
    }
    if (p.connectionId !== signal.connectionId) {
      if (this.leader(p.id)) {
        if (epoch > p.epoch && epoch < Number.MAX_SAFE_INTEGER && signal.type === 'status' && signal.payload.state === 'reset') {
          this.rebuild(p, epoch + 1);
          return;
        }
        // The peer may have missed a generation while its presence was offline.
        if (epoch < p.epoch && signal.type === 'status' && ['hello', 'reset'].includes(String(signal.payload.state))) {
          this.emit(p, 'status', { state: 'hello' });
        }
        return;
      }
      if (signal.type !== 'status' || signal.payload.state !== 'hello') return;
      if (epoch < p.epoch) {
        if (!p.open) this.emit(p, 'status', {state:'reset'});
        return;
      }
      this.dispose(p);
      p = this.create(p.id, p.session, epoch, Math.min(p.attempts + 1, MAX_RETRIES), p.clock);
      if (!p) return;
    }
    if (p.awaitingGeneration) return;
    if (p.seen.has(signal.messageId) || p.seen.size >= 4096) return;
    p.seen.set(signal.messageId, performance.now() + signal.expiresAt - peerNow);
    const peer = p;
    await this.enqueue(peer, () => this.handle(peer, signal));
  }

  private async handle(p: Peer, signal: Signal) {
    if (!signalIsFresh(signal,p.clock.now())) return;
    const pc = p.pc;
    const data = signal.payload;
    switch (signal.type) {
      case 'leave':
        this.retired.set(p.id + '.' + p.session, Date.now() + SIGNAL_TTL_MS * 2);
        this.removePeer(p.id, p.session);
        return;
      case 'status':
        if (data.state === 'reset') {
          if (this.leader(p.id)) this.rebuild(p);
          return;
        }
        if (data.state === 'hello') {
          this.emit(p, 'status', { state: 'ready' });
          const description = pc.localDescription;
          if (data.resendDescription === true && description) {
            if (p.publishedDescription?.type === description.type)
              this.publishDescription(p,p.publishedDescription.id);
          }
        }
        if (this.leader(p.id) && !p.channel) this.attach(p, pc.createDataChannel('room', { ordered: true }));
        if (!p.ready) {
          p.ready = true;
          if (!p.open && !Number.isFinite(p.deadline)) {
            p.attempts = 0;
            p.deadline = Date.now() + CONNECT_TIMEOUT;
          }
          // A local track may have raised negotiationneeded before the presence handshake.
          if (!this.leader(p.id) && pc.getSenders().some(sender => sender.track)) await this.offer(p);
        }
        this.progress(p);
        return;
      case 'offer':
      case 'answer': {
        const id = data.negotiationId as string;
        const sdp = data.sdp as string;
        if (p.acceptedDescription?.id === id && p.acceptedDescription.type === signal.type) {
          const accepted = pc.remoteDescription;
          if (accepted?.type === signal.type) {
            for (const candidate of additionalIceCandidates(accepted.sdp,sdp)) {
              if (!this.current(p)) return;
              await this.receiveCandidate(p,candidate);
            }
          }
          if (signal.type === 'offer' && p.publishedDescription?.type === 'answer' && p.publishedDescription.id === id &&
              pc.signalingState === 'stable') this.publishDescription(p,id);
          return;
        }
        if (signal.type === 'offer') {
          if (p.offers.has(id)) return;
          p.offers.add(id);
          if (p.offers.size > 128) p.offers.delete(p.offers.values().next().value!);
          if (this.leader(p.id) && (p.makingOffer || pc.signalingState !== 'stable')) {
            return;
          }
          // setRemoteDescription(offer) performs implicit rollback for the polite peer.
          p.localOffer = undefined;
        } else if (p.localOffer !== id || pc.signalingState !== 'have-local-offer') return;
        await pc.setRemoteDescription({ type: signal.type, sdp });
        if (!this.current(p)) return;
        p.acceptedDescription = {type:signal.type,id,applied:new Set()};
        p.ready = true;
        await this.flushCandidates(p);
        if (signal.type === 'offer') {
          await pc.setLocalDescription();
          if (pc.localDescription && this.current(p)) {
            this.publishDescription(p,id);
          }
        } else { p.localOffer = undefined; }
        this.progress(p);
        return;
      }
      case 'candidate':
        await this.receiveCandidate(p, data as RTCIceCandidateInit);
        return;
      case 'ice-restart':
        if (this.leader(p.id)) pc.restartIce();
        return;
    }
  }

  private async receiveCandidate(p: Peer, candidate: RTCIceCandidateInit) {
    const remote = p.pc.remoteDescription;
    const generation = candidateFragment(candidate.candidate,candidate.usernameFragment);
    // Offers can collide while sharing ICE credentials. Only accepted SDP determines
    // which generation is usable; a rolled-back offer can share its ufrag with an answer.
    if (!remote || (generation && !fragments(remote.sdp).has(generation))) {
      if (p.candidates.length >= 128) p.candidates.shift();
      p.candidates.push(candidate);
      return;
    }
    const key = JSON.stringify([generation, candidate.sdpMid ?? candidate.sdpMLineIndex, candidate.candidate]);
    const applied = p.acceptedDescription?.applied;
    if (applied?.has(key)) return;
    try {
      await p.pc.addIceCandidate(candidate);
    } catch { return; }
    if (!this.current(p)) return;
    if (applied && applied.size < 512) applied.add(key);
    p.remoteEvidence.observeDescription(p.pc.remoteDescription?.sdp);
    p.remoteEvidence.observeLine(candidate.candidate,candidate.usernameFragment);
    this.publishPaths(p);
  }

  private async flushCandidates(p: Peer) {
    const pending = p.candidates.splice(0);
    for (const candidate of pending) {
      if (!this.current(p)) return;
      await this.receiveCandidate(p, candidate);
    }
  }

  private publishPaths(p: Peer, stats?: RTCStatsReport) {
    const paths = observedDirectPaths(stats,p.localEvidence,p.remoteEvidence);
    const localGeneration = p.localEvidence.generation, remoteGeneration = p.remoteEvidence.generation;
    if (stats) p.lastChecks = {localGeneration,remoteGeneration,description:describeIceChecks(stats)};
    else if (p.lastChecks && (p.lastChecks.localGeneration !== localGeneration || p.lastChecks.remoteGeneration !== remoteGeneration))
      p.lastChecks = undefined;
    const iceChecks = p.lastChecks?.description;
    const chatTransport = describeChatTransport(p.pc,p.channel);
    if (paths.localDirectPaths !== (p.snapshot.localDirectPaths ?? '') || paths.remoteDirectPaths !== (p.snapshot.remoteDirectPaths ?? '') ||
        iceChecks !== p.snapshot.iceChecks || chatTransport !== p.snapshot.chatTransport) {
      p.snapshot = {...p.snapshot,...paths,iceChecks,chatTransport};
      this.changed();
    }
  }

  private async stats(p: Peer) {
    if (p.readingStats) return;
    p.readingStats = true;
    try {
      const localGeneration = p.localEvidence.generation, remoteGeneration = p.remoteEvidence.generation;
      const stats = await p.pc.getStats();
      if (!this.current(p)) return;
      if (localGeneration !== p.localEvidence.generation || remoteGeneration !== p.remoteEvidence.generation) return;
      this.publishPaths(p,stats);
      const route = selectedRoute(stats);
      if (p.open) this.status(p, route.state, route.detail, route.protocol);
    } catch {
      if (p.open) this.status(p, 'Connected', '浏览器无法读取候选路径统计');
    } finally { p.readingStats = false; }
  }
  private tick() {
    const now = Date.now();
    for (const [key, until] of this.retired) if (until < now) this.retired.delete(key);
    for (const [key, entry] of this.departed) if (entry.until < now) this.departed.delete(key);
    for (const p of this.peers.values()) {
      const receivedTime = performance.now();
      for (const [key, until] of p.seen) if (until <= receivedTime) p.seen.delete(key);
      if (p.open || (Number.isFinite(p.deadline) && (p.pc.localDescription || p.pc.remoteDescription))) void this.stats(p);
      if (p.open) continue;
      // A slow STUN server can keep gathering open past the watchdog. Repair a missing
      // trickle once during this negotiation without extending its deadline.
      if (p.ready && now < p.deadline && p.deadline - now <= CONNECT_TIMEOUT/2)
        this.publishCandidateUpdate(p,false);
      if (p.deadline <= now) this.recover(p);
      else if (!p.ready && Number.isFinite(p.deadline)) this.handshake(p);
    }
  }
  private recover(p: Peer, manual = false) {
    if (p.attempts >= MAX_RETRIES) {
      p.deadline = Infinity;
      this.status(p, 'Failed', this.failureDetail(p));
      return;
    }
    p.attempts++;
    p.deadline = Date.now() + CONNECT_TIMEOUT;
    if (!p.ready) {
      this.progress(p, WAIT_FOR_PEER);
      this.handshake(p);
      return;
    }
    if (!manual && p.attempts === 1 && p.localOffer && p.pc.signalingState === 'have-local-offer' && p.pc.localDescription) {
      this.publishDescription(p,p.localOffer);
      this.progress(p, '已重新发送连接请求，等待对方回应');
      return;
    }
    // Only the leader drives automatic repair while the transport is still viable.
    // An earlier timeout on the answering side must not tear down the leader's newer checks.
    if (!manual && !this.leader(p.id) && p.channel?.readyState !== 'closed' &&
        !['failed','closed','disconnected'].includes(p.pc.connectionState) &&
        !['failed','closed','disconnected'].includes(p.pc.iceConnectionState)) {
      this.progress(p);
      this.handshake(p);
      return;
    }
    if (p.attempts === 1 && p.pc.signalingState === 'stable' && p.pc.remoteDescription && p.channel?.readyState !== 'closed') {
      this.progress(p, '正在重新测试可用线路');
      p.furthestStage = Stage.Handshake;
      if (this.leader(p.id)) p.pc.restartIce();
      else this.emit(p, 'ice-restart', {});
    } else if (this.leader(p.id)) this.rebuild(p);
    else {
      this.progress(p, '等待对方重建连接');
      this.emit(p, 'status', { state: 'reset' });
    }
  }
  private rebuild(p: Peer, epoch = p.epoch + 1) {
    this.dispose(p);
    const next = this.create(p.id, p.session, epoch, p.attempts, p.clock);
    if (next) this.emit(next, 'status', { state: 'hello' });
  }

  updateIceServers(servers: RTCIceServer[], restartOpen = true): void {
    if (this.closed) throw new Error('房间已关闭');
    const previous = new Map<RTCPeerConnection, RTCConfiguration>();
    try {
      if (!this.peers.size) {
        // Validate with the browser even when all previous connection constructors failed.
        new RTCPeerConnection({ iceServers: servers, bundlePolicy: 'max-bundle' }).close();
      }
      for (const { pc } of this.peers.values()) {
        const config = pc.getConfiguration();
        pc.setConfiguration({ ...config, iceServers: servers });
        previous.set(pc, config);
      }
    } catch {
      for (const [pc, config] of previous) pc.setConfiguration(config);
      throw new Error('无法应用 ICE 配置，请检查 STUN/TURN 地址、端口和 TURN 凭据');
    }
    this.options = { ...this.options, iceServers: servers };
    for (const p of this.peers.values()) {
      if (p.open && !restartOpen) continue;
      if (!p.open) {
        p.attempts = 0;
        p.furthestStage = Stage.Handshake;
        p.deadline = Date.now() + CONNECT_TIMEOUT;
        this.status(p, 'Connecting', '正在使用新的 ICE 配置连接');
        if (!p.ready) this.handshake(p);
      }
      if (this.leader(p.id)) p.pc.restartIce();
      else this.emit(p, 'ice-restart', {});
    }
    for (const id of [...this.creationFailures.keys()]) this.retry(id);
  }

  retry(id: string) {
    const failedSession = this.creationFailures.get(id);
    if (failedSession) {
      this.creationFailures.delete(id);
      this.observePeer(id, failedSession);
      return;
    }
    const p = this.peers.get(id);
    if (p && !p.open) {
      p.attempts = 0;
      this.recover(p, true);
    }
  }

  retryAfterNetworkChange() {
    for (const p of [...this.peers.values()]) {
      if (!p.open && (p.snapshot.state === 'Disconnected' || p.snapshot.state === 'Failed')) this.retry(p.id);
    }
  }
  getConnection(id: string) { return this.peers.get(id)?.pc; }
  maxMessageSize(id: string) {
    const negotiated = this.peers.get(id)?.pc.sctp?.maxMessageSize;
    return negotiated === 0 ? MAX_FRAME : Math.min(MAX_FRAME, negotiated || 16 * 1024);
  }
  send(id: string, packet: object): boolean {
    const p = this.peers.get(id);
    const channel = p?.channel;
    if (!p?.open || channel?.readyState !== 'open' || channel.bufferedAmount > BUFFER_LIMIT * 2) return false;
    try {
      const data = JSON.stringify(packet);
      if (new TextEncoder().encode(data).byteLength > this.maxMessageSize(id)) return false;
      channel.send(data);
      return true;
    } catch { return false; }
  }
  async sendBinary(id: string, buffer: ArrayBuffer) {
    const p = this.peers.get(id);
    const channel = p?.channel;
    if (!p?.open || !channel || channel.readyState !== 'open') throw new Error('数据通道尚未连接');
    if (buffer.byteLength > this.maxMessageSize(id)) throw new Error('数据块超出协商上限');
    if (p.pendingSends >= 32) throw new Error('发送队列已满');
    p.pendingSends++;
    try {
      while (channel.bufferedAmount > BUFFER_LIMIT) await waitForBuffer(channel);
      if (!this.current(p) || !p.open || channel.readyState !== 'open') throw new Error('数据通道已关闭');
      channel.send(buffer);
    } finally { p.pendingSends--; }
  }
  private dispose(p: Peer) {
    this.peers.delete(p.id);
    if (p.open) this.options.onClose?.(p.id);
    p.open = false;
    const channel = p.channel;
    if (channel) {
      channel.onmessage = channel.onopen = channel.onclose = channel.onerror = null;
      channel.close();
    }
    const pc = p.pc;
    pc.onsignalingstatechange = pc.onicegatheringstatechange = null;
    pc.onconnectionstatechange = pc.oniceconnectionstatechange = pc.onicecandidateerror = pc.onicecandidate = null;
    pc.onnegotiationneeded = pc.ondatachannel = pc.ontrack = null;
    pc.close();
  }
  removePeer(id: string, session?: string) {
    const failedSession = this.creationFailures.get(id);
    if (failedSession && (!session || failedSession === session)) {
      this.creationFailures.delete(id);
      this.changed();
    }
    const p = this.peers.get(id);
    if (!p || (session !== undefined && session !== p.session)) return;
    this.departed.set(id + '.' + p.session, { epoch: p.epoch, until: Date.now() + 5 * 60_000 });
    this.dispose(p);
    this.changed();
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    for (const p of this.peers.values()) {
      this.emit(p, 'leave', {});
      this.dispose(p);
    }
    this.retired.clear();
    this.departed.clear();
    this.creationFailures.clear();
    this.changed();
  }
}
