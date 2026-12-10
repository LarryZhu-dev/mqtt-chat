import React from 'react';
import { AlertTriangle, Loader2, Radio, Wifi, WifiOff } from 'lucide-react';
import type { PeerSnapshot } from '../services/peerManager';

interface Props {
  signaling: boolean | null;
  peers: readonly PeerSnapshot[];
  onClick: () => void;
}

function indicator(signaling: Props['signaling'], peers: Props['peers']) {
  const open = peers.filter(peer => peer.open);
  if (!signaling) {
    if (open.length) return {icon: AlertTriangle, tone: 'warning', label: 'P2P 仍可通信，信令中断'};
    if (signaling === null) return {icon: Loader2, tone: 'pending', label: '正在连接房间信令'};
    return {icon: WifiOff, tone: 'error', label: '房间信令不可用'};
  }
  if (!peers.length) return {icon: Radio, tone: 'idle', label: '等待其他成员加入'};
  if (open.length === peers.length) {
    const routes = [...new Set(open.map(peer => peer.state).filter(state => state !== 'Connected'))];
    return {icon: Wifi, tone: 'connected', label: ['P2P 已连接', ...routes].join(' · ')};
  }
  const failed = peers.find(peer => peer.state === 'Failed');
  const disconnected = peers.find(peer => peer.state === 'Disconnected');
  const pending = peers.find(peer => !peer.open && peer.state === 'Connecting');
  const problem = failed ?? disconnected;
  if (open.length) {
    const detail = failed ? '部分成员连接失败' : disconnected ? '部分成员连接中断' : '其他成员正在连接';
    return {icon: AlertTriangle, tone: 'warning', label: `部分 P2P 通道可用，${detail}`};
  }
  if (problem) {
    const reason = failed ? 'P2P 连接失败' : 'P2P 连接中断';
    return {icon: WifiOff, tone: 'error', label: pending ? `${reason}，其他成员正在连接` : reason};
  }
  return {icon: Loader2, tone: 'pending', label: pending?.detail || '正在建立 P2P 连接'};
}

export function ConnectionIndicator({signaling, peers, onClick}: Props) {
  const {icon: Icon, tone, label} = indicator(signaling, peers);
  const description = `连接诊断，${label}${signaling ? '，信令已连接' : ''}`;
  return <button type="button" className={`btn-icon connection-icon connection-${tone}`}
    title={description} aria-label={description} aria-haspopup="dialog" onClick={onClick}>
    <Icon size={18} aria-hidden="true" />
  </button>;
}
