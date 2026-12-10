/** Mesh membership travels over the room's reliable WebRTC control DataChannel. */
export type CallMode = 'voice' | 'video' | 'screen';
export const MAX_CALL_MEMBERS = 4;
const INVITATION_MS = 45_000;
const RECONNECT_MS = 45_000;

export interface MediaTransport {
  send(peer: string, packet: object): boolean | void;
  getConnection(peer: string): RTCPeerConnection | undefined | null;
}

interface Invitation {
  id: string;
  host: string;
  mode: CallMode;
}

interface Session extends Invitation {
  members: string[];
  revision: number;
}

interface MediaFlags {
  mic: boolean;
  camera: boolean;
  screen: boolean;
}

interface Link extends MediaFlags {
  pc: RTCPeerConnection;
  senders: Map<string, RTCRtpSender>;
  stream: MediaStream;
  unlisten: Map<MediaStreamTrack, () => void>;
  writes: Promise<void>;
  outgoing: MediaStream;
  onSignalingChange: () => void;
}

export interface ConferenceView {
  incoming: Invitation | null;
  mode: CallMode | null;
  host: string | null;
  readyPeers: readonly string[];
  invited: readonly string[];
  members: readonly { id: string; ready: boolean; stream: MediaStream | null; flags: MediaFlags }[];
  localStream: MediaStream | null;
  flags: MediaFlags;
  startedAt: number | null;
  capturing: boolean;
  notice: string;
}

const noMedia = (): MediaFlags => ({ mic: false, camera: false, screen: false });

function validMode(value: unknown): value is CallMode {
  return value === 'voice' || value === 'video' || value === 'screen';
}

function mediaError(error: unknown) {
  if (error instanceof DOMException) {
    if (error.name === 'NotAllowedError') return '未获得采集权限，或已取消选择。';
    if (error.name === 'NotFoundError') return '未找到所选设备，请检查设备连接。';
    if (error.name === 'NotReadableError') return '设备无法读取，可能正在被其他应用占用。';
  }
  return error instanceof Error ? error.message : '无法启用媒体设备。';
}

export class MediaService {
  private listeners = new Set<() => void>();
  private online = new Set<string>();
  private links = new Map<string, Link>();
  private pending = new Map<string, ReturnType<typeof setTimeout>>();
  private recovery = new Map<string, ReturnType<typeof setTimeout>>();
  private ringTimer?: ReturnType<typeof setTimeout>;
  private incoming: Invitation | null = null;
  private session: Session | null = null;
  private audio: MediaStreamTrack | null = null;
  private camera: MediaStreamTrack | null = null;
  private display: MediaStreamTrack | null = null;
  private preview: MediaStream | null = null;
  private capturing = false;
  private acquiring = new Set<MediaStreamTrack>();
  private startedAt: number | null = null;
  private notice = '';
  private epoch = 0;
  private disposed = false;
  private deviceGeneration = { audio: 0, video: 0, display: 0 };
  private view: ConferenceView;

  constructor(
    readonly localId: string,
    private transport: MediaTransport,
    private devices: () => MediaDevices | undefined = () => navigator.mediaDevices,
  ) {
    this.view = this.snapshot();
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  getSnapshot = () => this.view;

  private flags(): MediaFlags {
    return { mic: !!this.audio?.enabled, camera: !!this.camera && !this.display, screen: !!this.display };
  }

  private snapshot(): ConferenceView {
    return {
      incoming: this.incoming, mode: this.session?.mode ?? null, host: this.session?.host ?? null,
      readyPeers: [...this.online], invited: [...this.pending.keys()],
      members: (this.session?.members ?? []).filter(id => id !== this.localId).map(id => {
        const link = this.links.get(id);
        return { id, ready: !!link, stream: link?.stream ?? null,
          flags: link ? { mic: link.mic, camera: link.camera, screen: link.screen } : noMedia() };
      }),
      localStream: this.preview, flags: this.flags(), startedAt: this.startedAt,
      capturing: this.capturing, notice: this.notice,
    };
  }

  private emit() {
    if (this.disposed) return;
    this.view = this.snapshot();
    for (const notify of this.listeners) notify();
  }

  private tell(peer: string, type: string, details: object = {}, id = this.session?.id) {
    if (!id) return false;
    try { return this.transport.send(peer, { type: 'call:' + type, callId: id, ...details }) !== false; }
    catch { return false; }
  }

  private tellRoster(peer: string) {
    const s = this.session;
    if (s?.host === this.localId) this.tell(peer, 'roster', { members: s.members, revision: s.revision });
  }

  private ready(peer: string) { this.tell(peer, 'ready', this.flags()); }

  private allowed(peer: string) {
    return peer !== this.localId && !!this.session?.members.includes(peer);
  }

  private refreshTracks() {
    for (const [id, link] of this.links) {
      this.syncTracks(id, link);
      this.tell(id, 'state', this.flags());
    }
    const tracks = [this.audio, this.display ?? this.camera].filter((t): t is MediaStreamTrack => !!t);
    this.preview = tracks.length ? new MediaStream(tracks) : null;
    this.emit();
  }

  private stop(track: MediaStreamTrack | null) {
    if (track) { track.onended = null; track.stop(); }
  }

  private install(kind: 'audio' | 'camera' | 'display', track: MediaStreamTrack | null) {
    if (this[kind] !== track) this.stop(this[kind]);
    this[kind] = track;
    if (track) {
      track.onended = () => {
        if (this[kind] !== track) return;
        this.install(kind, null);
        if (kind !== 'display') this.notice = kind === 'audio' ? '麦克风已断开。' : '摄像头已断开。';
        this.refreshTracks();
      };
    }
    if (this.camera) this.camera.enabled = !this.display;
  }

  private devicesOrThrow() {
    const devices = this.devices();
    if (!devices?.getUserMedia) throw new Error('当前环境不支持媒体采集，请使用 HTTPS 或 localhost。');
    return devices;
  }

  private async capture(mode: CallMode, epoch: number, micId?: string, cameraId?: string) {
    const devices = this.devicesOrThrow();
    let screen: MediaStream | undefined;
    let input: MediaStream | undefined;
    try {
      if (mode === 'screen') {
        if (!devices.getDisplayMedia) throw new Error('此浏览器不支持屏幕共享。');
        screen = await devices.getDisplayMedia({ video: true, audio: false });
        if (this.epoch !== epoch) return false;
        for (const track of screen.getTracks()) this.acquiring.add(track);
      }
      input = await devices.getUserMedia({
        audio: micId ? { deviceId: { exact: micId } } : true,
        video: mode === 'video' ? this.videoConstraints(cameraId) : false,
      });
      if (this.epoch !== epoch || this.disposed) return false;
      const mic = input.getAudioTracks()[0];
      const cam = input.getVideoTracks()[0];
      const display = screen?.getVideoTracks()[0];
      if (!mic || (mode === 'video' && !cam) || (mode === 'screen' && display?.readyState !== 'live')) {
        throw new Error('采集设备未返回可用的媒体轨道。');
      }
      this.install('audio', mic);
      this.install('camera', cam ?? null);
      this.install('display', display ?? null);
      this.refreshTracks();
      return true;
    } finally {
      for (const stream of [screen, input]) {
        for (const track of stream?.getTracks() ?? []) {
          this.acquiring.delete(track);
          if (track !== this.audio && track !== this.camera && track !== this.display) this.stop(track);
        }
      }
    }
  }

  private videoConstraints(id?: string): MediaTrackConstraints {
    return { width: { ideal: 640 }, height: { ideal: 360 }, frameRate: { ideal: 20 },
      ...(id ? { deviceId: { exact: id } } : {}) };
  }

  async start(peers: readonly string[], mode: CallMode, micId?: string, cameraId?: string) {
    if (this.session || this.incoming || this.capturing || this.disposed) return;
    const targets = [...new Set(peers)];
    if (!targets.length || targets.length >= MAX_CALL_MEMBERS || targets.some(p => !this.online.has(p) || p === this.localId)) {
      this.notice = '请选择 1 至 3 位已建立 P2P 连接的成员。'; this.emit(); return;
    }
    const epoch = ++this.epoch;
    this.notice = ''; this.capturing = true; this.emit();
    try {
      if (!await this.capture(mode, epoch, micId, cameraId)) return;
      this.session = { id: crypto.randomUUID(), host: this.localId, members: [this.localId], revision: 0, mode };
      for (const id of targets) this.invite(id);
      this.stopIfAlone('成员连接已断开，邀请未送达。');
    } catch (err) {
      if (epoch === this.epoch) this.reset(mediaError(err));
    } finally {
      if (epoch === this.epoch) { this.capturing = false; this.emit(); }
    }
  }

  invite(peer: string) {
    const s = this.session;
    if (!s || s.host !== this.localId || !this.online.has(peer) || s.members.includes(peer) || this.pending.has(peer)) return;
    if (s.members.length + this.pending.size >= MAX_CALL_MEMBERS) {
      this.notice = 'Mesh 会议最多 4 人，包含待接听成员。'; this.emit(); return;
    }
    if (!this.tell(peer, 'invite', { mode: s.mode })) {
      this.notice = '邀请未送达，请检查 P2P 连接。'; this.emit(); return;
    }
    this.pending.set(peer, setTimeout(() => {
      this.clearPending(peer); this.tell(peer, 'end');
      this.notice = '有成员未接听。'; this.stopIfAlone(this.notice); this.emit();
    }, INVITATION_MS));
    this.emit();
  }

  async accept(micId?: string, cameraId?: string) {
    const invite = this.incoming;
    if (!invite || this.capturing || this.disposed) return;
    const epoch = ++this.epoch;
    this.capturing = true; this.notice = ''; this.emit();
    try {
      // A screen-share recipient only opens their microphone.
      if (!await this.capture(invite.mode === 'video' ? 'video' : 'voice', epoch, micId, cameraId)) return;
      this.session = { ...invite, members: [this.localId, invite.host], revision: -1 };
      this.clearRing();
      if (!this.tell(invite.host, 'accept')) this.reset('发起人已断开连接。');
      else this.armRecovery(invite.host);
    } catch (err) {
      if (epoch === this.epoch) { this.tell(invite.host, 'decline', {}, invite.id); this.reset(mediaError(err)); }
    } finally {
      if (epoch === this.epoch) { this.capturing = false; this.emit(); }
    }
  }

  decline() {
    if (this.incoming) this.tell(this.incoming.host, 'decline', {}, this.incoming.id);
    this.reset('已拒绝来电。');
  }

  private clearPending(peer: string) {
    clearTimeout(this.pending.get(peer));
    this.pending.delete(peer);
  }
  private clearRing() { clearTimeout(this.ringTimer); this.incoming = null; }
  private clearRecovery(peer: string) {
    clearTimeout(this.recovery.get(peer)); this.recovery.delete(peer);
  }

  private armRecovery(peer: string) {
    if (this.recovery.has(peer)) return;
    this.recovery.set(peer, setTimeout(() => {
      this.clearRecovery(peer);
      if (!this.allowed(peer) || this.links.has(peer)) return;
      if (peer === this.session?.host) this.reset('与会议发起人的连接超时，通话已结束。');
      else if (this.session?.host === this.localId) this.removeMember(peer, '成员连接超时。');
    }, RECONNECT_MS));
  }

  private stopIfAlone(notice: string) {
    if (this.session?.host === this.localId && this.session.members.length === 1 && !this.pending.size) this.reset(notice);
  }

  private publishRoster() {
    if (!this.session) return;
    this.session.revision++;
    for (const peer of this.session.members.filter(p => p !== this.localId)) {
      this.tellRoster(peer);
      if (!this.links.has(peer)) { this.ready(peer); this.armRecovery(peer); }
    }
  }

  private removeMember(peer: string, notice: string) {
    if (!this.session) return;
    this.detach(peer); this.clearRecovery(peer);
    this.session.members = this.session.members.filter(id => id !== peer);
    this.notice = notice; this.publishRoster(); this.stopIfAlone(notice); this.emit();
  }

  receive(peer: string, body: unknown) {
    if (this.disposed || peer === this.localId || !body || typeof body !== 'object') return;
    const p = body as Record<string, unknown>;
    const id = p.callId;
    if (typeof id !== 'string' || !/^[a-zA-Z0-9-]{1,64}$/.test(id)) return;
    if (p.type === 'call:invite' && validMode(p.mode)) {
      if (this.incoming?.id === id && this.incoming.host === peer) return;
      if (this.session?.id === id && this.session.host === peer) { this.tell(peer, 'accept'); return; }
      if (this.capturing || this.session || this.incoming) { this.tell(peer, 'decline', {}, id); return; }
      this.incoming = { id, host: peer, mode: p.mode }; this.notice = '';
      this.ringTimer = setTimeout(() => {
        this.tell(peer, 'decline', { reason: 'timeout' }, id);
        this.reset('未接来电。');
      }, INVITATION_MS);
      this.emit(); return;
    }
    if (p.type === 'call:end' && id === this.incoming?.id && peer === this.incoming.host) {
      this.reset('发起人已取消邀请。'); return;
    }
    const s = this.session;
    if (!s || s.id !== id) {
      if (p.type === 'call:ready' || p.type === 'call:roster') this.tell(peer, 'gone', {}, id);
      return;
    }
    switch (p.type) {
      case 'call:accept':
        if (s.host !== this.localId || !this.pending.has(peer)) return;
        this.clearPending(peer);
        if (s.members.length >= MAX_CALL_MEMBERS) { this.tell(peer, 'end'); return; }
        s.members = [...s.members, peer]; this.publishRoster(); break;
      case 'call:decline':
        if (s.host !== this.localId || !this.pending.has(peer)) return;
        this.clearPending(peer);
        this.notice = p.reason === 'timeout' ? '有成员未接听。' : '有成员拒绝了邀请或正在通话。';
        this.stopIfAlone(this.notice); break;
      case 'call:roster': {
        const members = p.members;
        if (peer !== s.host || !Number.isSafeInteger(p.revision) || Number(p.revision) <= s.revision ||
          !Array.isArray(members) || members.length < 2 || members.length > MAX_CALL_MEMBERS ||
          !members.includes(this.localId) || !members.includes(peer) || new Set(members).size !== members.length ||
          !members.every(item => typeof item === 'string' && item.length > 0 && item.length <= 128)) return;
        for (const old of s.members) if (!members.includes(old)) { this.detach(old); this.clearRecovery(old); }
        s.members = [...members]; s.revision = Number(p.revision);
        for (const member of s.members) if (this.allowed(member) && !this.links.has(member)) this.ready(member);
        break;
      }
      case 'call:ready':
      case 'call:state': {
        if (!this.allowed(peer) || typeof p.mic !== 'boolean' || typeof p.camera !== 'boolean' || typeof p.screen !== 'boolean') return;
        let link = this.links.get(peer);
        if (!link || link.pc !== this.transport.getConnection(peer)) {
          if (p.type !== 'call:ready' || !this.online.has(peer)) return;
          this.detach(peer);
          link = this.attach(peer);
          if (!link) return;
          this.ready(peer);
        }
        Object.assign(link, { mic: p.mic, camera: p.camera, screen: p.screen });
        break;
      }
      case 'call:gone':
      case 'call:leave':
        if (!this.allowed(peer)) return;
        if (peer === s.host) { this.reset('发起人已离开，通话已结束。'); return; }
        if (s.host === this.localId) this.removeMember(peer, '成员已离开通话。');
        else this.detach(peer);
        break;
      case 'call:end':
        if (peer === s.host) this.reset('发起人已结束通话。');
        return;
      default: return;
    }
    this.emit();
  }

  private attach(peer: string): Link | undefined {
    const pc = this.transport.getConnection(peer);
    if (!pc || pc.signalingState === 'closed') return;
    const link: Link = { pc, stream: new MediaStream(), senders: new Map(), unlisten: new Map(),
      writes: Promise.resolve(), outgoing: new MediaStream(), onSignalingChange: () => {
        if (this.links.get(peer) === link) this.syncTracks(peer, link);
      }, ...noMedia() };
    this.links.set(peer, link); this.clearRecovery(peer);
    pc.addEventListener('signalingstatechange', link.onSignalingChange);
    this.startedAt ??= Date.now();
    for (const transceiver of pc.getTransceivers()) {
      this.addRemoteTrack(link, transceiver.receiver.track);
    }
    this.syncTracks(peer, link);
    return link;
  }

  private syncTracks(peer: string, link: Link) {
    // Only the designated offerer creates media sections. The answerer enables
    // the offered transceivers before its SDP answer. Keep the two slots across
    // calls on the same PC, so device switches do not race new SDP offers.
    const pc = link.pc;
    if (pc.signalingState === 'closed') return;
    try {
      for (const kind of ['audio', 'video'] as const) {
        if (link.senders.has(kind)) continue;
        const track = kind === 'audio' ? this.audio : this.display ?? this.camera;
        let slot = pc.getTransceivers().find(tx => tx.receiver.track.kind === kind && tx.receiver.track.readyState !== 'ended');
        if (!slot && this.localId < peer) {
          slot = pc.addTransceiver(track ?? kind, { direction: 'sendrecv', streams: [link.outgoing] });
        }
        if (!slot) continue;
        if (slot.direction !== 'sendrecv') slot.direction = 'sendrecv';
        link.senders.set(kind, slot.sender);
      }
    } catch {
      this.notice = '无法协商音视频轨道，请检查网络后重新加入通话。'; this.emit(); return;
    }
    link.writes = link.writes.then(async () => {
      for (const [kind, sender] of link.senders) {
        if (this.links.get(peer) !== link || pc.signalingState === 'closed') return;
        const track = kind === 'audio' ? this.audio : this.display ?? this.camera;
        if (sender.track !== track) await sender.replaceTrack(track);
      }
    }).catch(() => {
      if (this.links.get(peer) !== link) return;
      this.notice = '所选设备的媒体轨道无法发送，请更换设备或重新加入通话。'; this.emit();
    });
  }

  private addRemoteTrack(link: Link, track: MediaStreamTrack) {
    if (track.readyState === 'ended' || link.unlisten.has(track)) return;
    // Glare and camera restart can leave multiple video receivers on the same
    // connection. A newly negotiated, muted receiver must not hide live media.
    const choose = (preferred?: MediaStreamTrack) => {
      const current = link.stream.getTracks().find(t => t.kind === track.kind);
      const candidates = [...link.unlisten.keys()].filter(t => t.kind === track.kind && t.readyState === 'live');
      const next = (preferred && candidates.includes(preferred) && !preferred.muted ? preferred : undefined)
        ?? candidates.find(t => t === current && !t.muted) ?? candidates.find(t => !t.muted) ?? candidates[0];
      if (current !== next) {
        if (current) link.stream.removeTrack(current);
        if (next) link.stream.addTrack(next);
      }
      this.emit();
    };
    const unmute = () => choose(track);
    const mute = () => choose();
    const ended = () => { link.unlisten.get(track)?.(); link.unlisten.delete(track); choose(); };
    track.addEventListener('ended', ended);
    track.addEventListener('unmute', unmute);
    track.addEventListener('mute', mute);
    link.unlisten.set(track, () => {
      track.removeEventListener('ended', ended);
      track.removeEventListener('unmute', unmute);
      track.removeEventListener('mute', mute);
    });
    choose(track);
  }

  onTrack(peer: string, event: RTCTrackEvent) {
    const link = this.links.get(peer);
    if (!link || link.pc !== this.transport.getConnection(peer) || (event.target && event.target !== link.pc)) return;
    this.addRemoteTrack(link, event.track); this.syncTracks(peer, link); this.emit();
  }

  private detach(peer: string) {
    const link = this.links.get(peer);
    if (!link) return;
    this.links.delete(peer);
    link.pc.removeEventListener('signalingstatechange', link.onSignalingChange);
    for (const sender of link.senders.values()) {
      if (link.pc.signalingState !== 'closed') {
        void sender.replaceTrack(null).catch(() => {
          if (link.pc.signalingState !== 'closed' && !this.links.has(peer)) link.pc.removeTrack(sender);
        });
      }
    }
    for (const cleanup of link.unlisten.values()) cleanup();
    for (const track of link.stream.getTracks()) link.stream.removeTrack(track);
  }

  onOpen(peer: string) {
    if (this.disposed) return;
    this.online.add(peer);
    if (this.allowed(peer)) { this.tellRoster(peer); this.ready(peer); }
    this.emit();
  }

  onClose(peer: string) {
    if (this.disposed) return;
    this.online.delete(peer); this.detach(peer);
    if (this.incoming?.host === peer) this.reset('发起人已断开连接。');
    if (this.pending.has(peer)) { this.clearPending(peer); this.stopIfAlone('受邀成员已断开连接。'); }
    if (this.allowed(peer)) this.armRecovery(peer);
    this.emit();
  }

  toggleMic() {
    if (!this.audio) return;
    this.audio.enabled = !this.audio.enabled; this.refreshTracks();
  }

  async selectDevice(kind: 'audio' | 'video', id?: string) {
    if (!this.session) return;
    const generation = ++this.deviceGeneration[kind];
    const epoch = this.epoch;
    try {
      const stream = await this.devicesOrThrow().getUserMedia({
        audio: kind === 'audio' ? (id ? { deviceId: { exact: id } } : true) : false,
        video: kind === 'video' ? this.videoConstraints(id) : false,
      });
      const next = stream.getTracks().find(t => t.kind === kind);
      const current = this.epoch === epoch && generation === this.deviceGeneration[kind];
      for (const track of stream.getTracks()) if (!current || track !== next) this.stop(track);
      if (!current) return;
      if (!next) throw new Error('采集设备未返回可用轨道。');
      if (kind === 'audio' && this.audio) next.enabled = this.audio.enabled;
      this.install(kind === 'audio' ? 'audio' : 'camera', next); this.refreshTracks();
    } catch (err) {
      if (this.epoch === epoch && generation === this.deviceGeneration[kind]) { this.notice = mediaError(err); this.emit(); }
    }
  }

  toggleCamera(id?: string) {
    if (this.camera) {
      this.deviceGeneration.video++;
      this.install('camera', null); this.refreshTracks();
    } else void this.selectDevice('video', id);
  }

  async toggleScreen() {
    if (!this.session) return;
    const epoch = this.epoch;
    const generation = ++this.deviceGeneration.display;
    if (this.display) { this.install('display', null); this.refreshTracks(); return; }
    try {
      const devices = this.devicesOrThrow();
      if (!devices.getDisplayMedia) throw new Error('此浏览器不支持屏幕共享。');
      const stream = await devices.getDisplayMedia({ video: true, audio: false });
      const next = stream.getVideoTracks()[0];
      const current = this.epoch === epoch && generation === this.deviceGeneration.display;
      for (const track of stream.getTracks()) if (!current || track !== next) this.stop(track);
      if (!current) return;
      if (!next) throw new Error('未获取到屏幕共享轨道。');
      this.install('display', next); this.refreshTracks();
    } catch (err) {
      if (epoch === this.epoch && generation === this.deviceGeneration.display) { this.notice = mediaError(err); this.emit(); }
    }
  }

  private reset(notice: string) {
    this.epoch++; this.clearRing();
    for (const id of this.pending.keys()) this.clearPending(id);
    for (const id of this.recovery.keys()) this.clearRecovery(id);
    for (const id of this.links.keys()) this.detach(id);
    for (const track of [this.audio, this.camera, this.display, ...this.acquiring]) this.stop(track);
    this.acquiring.clear();
    this.audio = null; this.camera = null; this.display = null; this.preview = null;
    this.session = null; this.startedAt = null; this.capturing = false; this.notice = notice;
    this.emit();
  }

  hangup() {
    if (this.incoming) { this.decline(); return; }
    if (this.session) {
      const type = this.session.host === this.localId ? 'end' : 'leave';
      for (const id of [...this.session.members, ...this.pending.keys()]) if (id !== this.localId) this.tell(id, type);
    }
    this.reset('通话已结束。');
  }

  dismissNotice() { this.notice = ''; this.emit(); }

  dispose() {
    if (this.disposed) return;
    this.disposed = true; this.hangup(); this.listeners.clear(); this.online.clear();
  }
}

