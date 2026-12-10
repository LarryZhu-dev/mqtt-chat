import React, { useState } from 'react';
import { X } from 'lucide-react';
import type { OnlineUser } from '../types';
import type { PeerSnapshot } from '../services/peerManager';
import { iceServers, readIce, saveIce, RELAY_ENABLED } from '../services/iceSettings';

const stateLabels: Record<PeerSnapshot['state'],string> = {
  Connecting:'连接中', Connected:'已连接', Disconnected:'已断开', Failed:'连接失败',
  'IPv6 P2P Direct':'已直连（IPv6）', 'IPv4 P2P Direct':'已直连（IPv4）', 'TURN Relay':'已通过备用线路连接'
};

export function NetworkPanel({peers,users,signalingReady,close,retry,apply}: {
  peers:PeerSnapshot[]; users:Map<string,OnlineUser>; signalingReady:boolean|null; close:()=>void; retry:(id:string)=>void; apply:(servers:RTCIceServer[])=>void
}) {
  const [settings,setSettings] = useState(readIce);
  const [error,setError] = useState('');
  const [copyResult,setCopyResult] = useState('');
  async function copyDiagnostics() {
    const report = peers.map((peer,i) => [
      `连接 ${i+1} · ${stateLabels[peer.state]} ${peer.protocol}`.trimEnd(),
      peer.detail,
      '本机发现 · ' + (peer.localDirectPaths || '尚未观测到本机直连地址'),
      '对方地址 · ' + (peer.remoteDirectPaths || '尚未确认对方的直连地址'),
      peer.iceChecks || '尚未取得线路检查统计',
      peer.chatTransport
    ].filter(Boolean).join('\n')).join('\n\n');
    try {
      await navigator.clipboard.writeText(report);
      setCopyResult('已复制');
    } catch { setCopyResult('复制不可用，可直接选择诊断文字'); }
  }
  return <div className="modal-overlay" onClick={close}><section role="dialog" aria-label="连接诊断" className="modal-content network-panel" onClick={e=>e.stopPropagation()}>
    <header className="flex items-center gap-2"><h2 className="flex-1">连接诊断</h2>
      {!!peers.length && <button className="btn-icon" type="button" onClick={copyDiagnostics}>复制诊断</button>}
      <button aria-label="关闭" className="btn-icon" onClick={close}><X/></button></header>
    {copyResult && <small role="status">{copyResult}</small>}
    {peers.map(p=><div key={p.id} className="peer-route"><strong>{users.get(p.id)?.username || p.id}</strong><span>{stateLabels[p.state]} {p.protocol}</span>
      {p.detail && <small>{p.detail}</small>}
      {!p.open && p.iceChecks && <small>{p.iceChecks}</small>}
      <details><summary>直连地址类型</summary>
        <p>本机发现 · {p.localDirectPaths || '尚未观测到本机直连地址'}</p>
        <p>对方地址 · {p.remoteDirectPaths || '尚未确认对方的直连地址'}</p>
        {p.open && p.iceChecks && <p>{p.iceChecks}</p>}
        {p.chatTransport && <p>{p.chatTransport}</p>}
      </details>
      {['Failed','Disconnected'].includes(p.state) && <button onClick={()=>retry(p.id)}>重新连接</button>}</div>)}
    {peers.length===0 && <p>{signalingReady
      ? '等待其他成员加入房间。请确认两台设备打开了同一条完整邀请链接。'
      : signalingReady === false ? '房间信令未连通，暂时无法发现其他设备。' : '正在连接房间，尚未开始发现其他设备。'}</p>}
    {users.size > 8 && <p>当前成员较多，视频通话对上行带宽和设备性能的要求较高。</p>}
    <p>直连双方可能获知彼此的网络地址。</p>
    <details><summary>高级网络设置</summary><form onSubmit={e=>{e.preventDefault();try {apply(iceServers(settings));saveIce(settings);close();}catch(err){setError((err as Error).message);}}}>
      {([['stun','STUN 地址'],['turn','TURN 地址'],['username','TURN 用户名'],['credential','TURN 密码']] as const).filter(([key])=> key === 'stun' || RELAY_ENABLED).map(([k,label])=>
        <label key={k}>{label}<input className="styled-input" type={k==='credential'?'password':'text'} value={settings[k]} onChange={e=>setSettings({...settings,[k]:e.target.value})}/></label>)}
      <small>多个地址用空格分隔。保存后重新协商网络路径，传输期间可能短暂中断。</small>
      {error && <p role="alert">{error}</p>}<button className="btn-primary">保存并重新连接</button>
    </form></details>
  </section></div>;
}
