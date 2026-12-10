import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { Check, Maximize, Mic, MicOff, MonitorUp, Phone, PhoneOff, Users, Video, VideoOff, X } from 'lucide-react';
import { CallMode, MAX_CALL_MEMBERS, MediaService } from '../services/mediaService';
import './ConferencePanel.css';

interface Member { clientId: string; username: string }
interface Props { service: MediaService; members: readonly Member[] }

const modeNames: Record<CallMode, string> = { voice: '语音通话', video: '视频通话', screen: '屏幕共享' };

function Tile({ stream, name, local, video, mic, screen, ready }: {
  stream: MediaStream | null; name: string; local?: boolean;
  video: boolean; mic: boolean; screen: boolean; ready: boolean;
}) {
  const player = useRef<HTMLVideoElement>(null);
  const tile = useRef<HTMLDivElement>(null);
  const [needsPlay, setNeedsPlay] = useState(false);
  const [fullError, setFullError] = useState(false);
  const [hasFrame, setHasFrame] = useState(false);
  useEffect(() => {
    const el = player.current;
    if (!el) return;
    let active = true;
    setHasFrame(false);
    el.srcObject = stream;
    const play = () => {
      if (!stream || !stream.getTracks().length) return;
      void el.play().then(() => { if (active) setNeedsPlay(false); }).catch(e => {
        if (active && e.name === 'NotAllowedError') setNeedsPlay(true);
      });
    };
    play();
    el.addEventListener('loadedmetadata', play);
    stream?.addEventListener('addtrack', play);
    return () => {
      active = false; el.removeEventListener('loadedmetadata', play); stream?.removeEventListener('addtrack', play);
      el.srcObject = null;
    };
  }, [stream]);
  const playableVideo = (video || screen) && hasFrame;
  const frameSize = () => setHasFrame(!!player.current?.videoWidth && !!player.current?.videoHeight);
  return <div className="conference-tile" ref={tile}>
    <video ref={player} muted={local} playsInline autoPlay onLoadedData={frameSize} onResize={frameSize} className={playableVideo ? 'show-picture' : ''} />
    {!playableVideo && <div className="conference-avatar" aria-hidden>{name.slice(0, 1)}</div>}
    <button className="btn-icon conference-full" type="button" title="全屏显示" aria-label={'全屏显示 ' + name}
      onClick={async () => {
        try {
          if (document.fullscreenElement) await document.exitFullscreen();
          else if (tile.current?.requestFullscreen) await tile.current.requestFullscreen();
          else throw new Error();
        } catch { setFullError(true); }
      }}><Maximize size={16} /></button>
    {fullError && <small className="conference-full-error" role="status">当前环境不支持全屏</small>}
    {needsPlay && <button type="button" className="btn-primary conference-play"
      onClick={() => player.current?.play().then(() => setNeedsPlay(false)).catch(() => {})}>播放通话</button>}
    <div className="conference-caption">
      <span>{name}{local ? '（我）' : ''}</span>
      {ready ? <>{mic ? <Mic size={14} aria-label="麦克风开启" /> : <MicOff size={14} aria-label="麦克风静音" />}
        {screen ? <MonitorUp size={15} aria-label="共享屏幕中" /> : video ? <Video size={15} aria-label="摄像头开启" /> : <VideoOff size={15} aria-label="摄像头关闭" />}</>
        : <small>等待连接</small>}
    </div>
  </div>;
}

export const ConferencePanel: React.FC<Props> = ({ service, members }) => {
  const state = useSyncExternalStore(service.subscribe, service.getSnapshot);
  const [picker, setPicker] = useState<CallMode | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [collapsed, setCollapsed] = useState(false);
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [micId, setMicId] = useState('');
  const [camId, setCamId] = useState('');
  const [now, setNow] = useState(Date.now);
  const names = useRef(new Map<string, string>());
  for (const m of members) names.current.set(m.clientId, m.username);
  const name = (id: string) => names.current.get(id) || id;
  const open = !!(picker || state.incoming || state.mode || state.capturing);
  useEffect(() => {
    if (!state.startedAt) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [state.startedAt]);
  useEffect(() => {
    if (!open || !navigator.mediaDevices?.enumerateDevices) return;
    let active = true;
    const update = () => navigator.mediaDevices.enumerateDevices().then(items => { if (active) setDevices(items); }).catch(() => {});
    void update();
    navigator.mediaDevices.addEventListener('devicechange', update);
    return () => { active = false; navigator.mediaDevices.removeEventListener('devicechange', update); };
  }, [open, state.mode, state.capturing]);
  useEffect(() => {
    if (!state.mode) setCollapsed(false);
    if (state.incoming || state.mode) setPicker(null);
  }, [state.incoming, state.mode]);

  const request = (mode: CallMode) => {
    setCollapsed(false); setPicker(mode);
    setSelected(state.readyPeers.length === 1 ? [state.readyPeers[0]] : []);
  };
  const selectedPeers = selected.filter(id => state.readyPeers.includes(id));
  const waiting = state.invited.length > 0 && !state.members.length;
  const sec = Math.max(0, Math.floor((now - (state.startedAt ?? now)) / 1000));
  const duration = Math.floor(sec / 60) + ':' + (sec % 60).toString().padStart(2, '0');
  const hasCall = !!state.mode;
  const deviceSelector = (kind: 'audioinput' | 'videoinput') => {
    const audio = kind === 'audioinput';
    return <label>{audio ? '麦克风' : '摄像头'}
      <select aria-label={audio ? '音频输入设备' : '摄像头设备'} value={audio ? micId : camId}
        onChange={e => {
          const id = e.target.value;
          if (audio) setMicId(id); else setCamId(id);
          if (hasCall && (audio || state.flags.camera)) void service.selectDevice(audio ? 'audio' : 'video', id || undefined);
        }}>
        <option value="">系统默认</option>
        {devices.filter(d => d.kind === kind && d.deviceId).map((d, i) =>
          <option key={d.deviceId} value={d.deviceId}>{d.label || (audio ? '麦克风 ' : '摄像头 ') + (i + 1)}</option>)}
      </select>
    </label>;
  };

  const minimized = collapsed && hasCall;
  const modal = open && <div className={minimized ? "conference-minimized" : "modal-overlay conference-overlay"} aria-hidden={minimized || undefined}
    ref={node => { if (node) node.inert = minimized; }}>
    <section className="modal-content conference-dialog" role="dialog" aria-label={state.incoming ? '收到来电' : '通话'} aria-modal="true">
      <header className="conference-heading"><div>
        <h2>{state.incoming ? name(state.incoming.host) + ' 邀请你加入' + modeNames[state.incoming.mode] :
          hasCall && state.members.length + state.invited.length > 1 ? '多人会议' : modeNames[state.mode ?? picker ?? 'voice']}</h2>
        {hasCall && <small>{waiting ? '等待接听' : state.startedAt ? '通话 ' + duration : '正在连接'} · {state.members.length + 1} / {MAX_CALL_MEMBERS} 人</small>}
      </div>
      {hasCall && <button type="button" className="btn-icon" onClick={() => setCollapsed(true)}>收起</button>}
      {!hasCall && !state.incoming && <button type="button" className="btn-icon" aria-label="取消" onClick={() => {
        if (state.capturing) service.hangup();
        setPicker(null);
      }}><X size={20} /></button>}</header>
      {state.notice && <p className="conference-notice" role="status">{state.notice}</p>}
      {state.incoming && <p>接听后将启用{state.incoming.mode === 'video' ? '麦克风和摄像头' : '麦克风'}。会议最多容纳 4 人。</p>}
      {picker && !hasCall && !state.incoming && <fieldset className="conference-choice">
        <legend>选择通话成员（最多 3 位）</legend>
        {members.filter(m => m.clientId !== service.localId).map(m => {
          const ready = state.readyPeers.includes(m.clientId);
          const checked = selectedPeers.includes(m.clientId);
          return <label key={m.clientId}><input type="checkbox" checked={checked}
            disabled={state.capturing || !ready || (!checked && selectedPeers.length === 3)}
            onChange={() => setSelected(checked ? selectedPeers.filter(id => id !== m.clientId) : [...selectedPeers, m.clientId])} />
            {m.username}{!ready && <small>等待 P2P 连接</small>}</label>;
        })}
        {!state.readyPeers.length && <small>正在等待房间内其他成员建立 P2P 连接。</small>}
      </fieldset>}
      {hasCall && <>
        <div className="conference-grid">
          <Tile name={name(service.localId)} local ready stream={state.localStream} video={state.flags.camera}
            screen={state.flags.screen} mic={state.flags.mic} />
          {state.members.map(m => <Tile key={m.id} name={name(m.id)} ready={m.ready} stream={m.stream}
            video={m.flags.camera} screen={m.flags.screen} mic={m.flags.mic} />)}
        </div>
        {!!state.invited.length && <p>等待接听 · {state.invited.map(name).join('、')}</p>}
      </>}
      <div className="conference-devices">
        {deviceSelector('audioinput')}{deviceSelector('videoinput')}
      </div>
      <div className="conference-actions">
        {state.incoming ? <>
          <button className="btn-primary" type="button" disabled={state.capturing} onClick={() => void service.accept(micId, camId)}>
            <Check size={17} />{state.capturing ? '等待设备授权' : '接听'}</button>
          <button className="conference-danger" type="button" onClick={() => service.decline()}><PhoneOff size={17} />拒绝</button>
        </> : hasCall ? <>
          <button type="button" className="btn-icon" onClick={() => state.localStream?.getAudioTracks().length ? service.toggleMic() : void service.selectDevice('audio', micId)}>
            {state.flags.mic ? <Mic size={18}/> : <MicOff size={18}/>}{state.flags.mic ? '静音' : '开启麦克风'}</button>
          <button type="button" className="btn-icon" disabled={state.flags.screen} onClick={() => service.toggleCamera(camId)}>
            {state.flags.camera ? <VideoOff size={18}/> : <Video size={18}/>}{state.flags.camera ? '关闭摄像头' : '开启摄像头'}</button>
          <button type="button" className="btn-icon" onClick={() => void service.toggleScreen()}><MonitorUp size={18}/>
            {state.flags.screen ? '停止共享' : '共享屏幕'}</button>
          <button type="button" className="conference-danger" onClick={() => service.hangup()}><PhoneOff size={17}/>
            {state.host === service.localId && state.members.length + state.invited.length > 1 ? '结束会议' : '挂断'}</button>
        </> : picker && <button type="button" disabled={!selectedPeers.length || state.capturing} className="btn-primary"
          onClick={() => void service.start(selectedPeers, picker, micId, camId)}><Phone size={17}/>
          {state.capturing ? '等待设备授权' : '发起' + modeNames[picker]}</button>}
      </div>
      {hasCall && state.host === service.localId && <div className="conference-invite">
        {state.members.length + state.invited.length + 1 < MAX_CALL_MEMBERS ?
          state.readyPeers.filter(id => !state.members.some(m => m.id === id) && !state.invited.includes(id)).map(id =>
            <button className="btn-icon" type="button" key={id} onClick={() => service.invite(id)}><Users size={16}/>邀请 {name(id)}</button>)
          : <small>已达 4 人上限（含待接听成员）</small>}
      </div>}
    </section>
  </div>;
  return <div className="conference-entry">
    {hasCall || state.incoming ? <button type="button" className="btn-icon" onClick={() => setCollapsed(false)}>
      <Phone size={17}/>{state.incoming ? '来电' : '通话中'}</button> : <>
      <button type="button" className="btn-icon" title="语音通话" aria-label="语音通话" onClick={() => request('voice')}><Phone size={18}/></button>
      <button type="button" className="btn-icon" title="视频通话" aria-label="视频通话" onClick={() => request('video')}><Video size={19}/></button>
      <button type="button" className="btn-icon" title="屏幕共享" aria-label="屏幕共享" onClick={() => request('screen')}><MonitorUp size={19}/></button>
    </>}
    {!open && state.notice && <button type="button" className="conference-dismiss" title="关闭提示" onClick={() => service.dismissNotice()}>{state.notice} ×</button>}
    {modal && createPortal(modal, document.body)}
  </div>;
};
