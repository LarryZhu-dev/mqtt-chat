/** Only an explicitly selected pair identifies the transport's current route. */
export function selectedCandidatePair(stats: RTCStatsReport): RTCIceCandidatePairStats | undefined {
  let transportPair: RTCIceCandidatePairStats | undefined;
  let explicitPair: RTCIceCandidatePairStats | undefined;
  stats.forEach(row => {
    if (row.type === 'transport' && row.selectedCandidatePairId) {
      const pair = stats.get(row.selectedCandidatePairId);
      if (pair?.type === 'candidate-pair') transportPair = pair;
    }
    if (row.type === 'candidate-pair' && row.selected === true) explicitPair = row;
  });
  return transportPair ?? explicitPair;
}

function hasCount(value: number | undefined): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0;
}

export function describeIceChecks(stats?: RTCStatsReport): string {
  if (!stats) return '尚未取得线路检查统计';
  const selected = selectedCandidatePair(stats);
  if (selected) return selected.state === 'failed' ? '此前选用的线路检查已失败' : '浏览器已选定通信线路';
  const pairs: RTCIceCandidatePairStats[] = [];
  stats.forEach(row => { if (row.type === 'candidate-pair') pairs.push(row); });
  if (!pairs.length) return '浏览器尚未报告候选地址对';
  if (pairs.some(p => p.state === 'succeeded')) return '已有线路检查成功，浏览器尚未报告选定线路';

  const allFailed = pairs.every(p => p.state === 'failed');
  // Missing counters mean unknown. Incoming requests and outgoing replies do not
  // establish that a reply to one of our own checks reached this device.
  const sent = pairs.some(p => hasCount(p.requestsSent) && p.requestsSent > 0);
  const noReplies = pairs.every(p => p.responsesReceived === 0);
  if (sent && noReplies) return allFailed
    ? '已报告的线路检查均失败，本机发出的检查未收到应答'
    : '本机已发出线路检查，统计中尚未收到应答';
  if (allFailed) return '已报告的线路检查均失败';
  if (pairs.some(p => hasCount(p.responsesReceived) && p.responsesReceived > 0))
    return '本机已收到线路检查应答，浏览器尚未报告选定线路';
  if (sent || pairs.some(p => p.state === 'in-progress')) return '浏览器正在检查候选线路';
  if (pairs.every(p => p.state === 'waiting' || p.state === 'frozen')) return '已形成候选地址对，等待线路检查';
  return '浏览器已报告候选地址对，尚未报告可用线路';
}

const transportState = {
  new:'等待建立', connecting:'正在建立', connected:'已建立', failed:'失败', closed:'已关闭'
};
const channelState = {
  connecting:'正在打开', open:'已打开', closing:'正在关闭', closed:'已关闭'
};

export function describeChatTransport(pc: RTCPeerConnection, channel?: RTCDataChannel): string {
  const parts: string[] = [];
  const dtls = pc.sctp?.transport?.state;
  const sctp = pc.sctp?.state;
  if (dtls && transportState[dtls]) parts.push('加密连接' + transportState[dtls]);
  if (sctp && transportState[sctp]) parts.push('数据传输连接' + transportState[sctp]);
  if (channel && channelState[channel.readyState]) parts.push('聊天通道' + channelState[channel.readyState]);
  return parts.join(' · ') || '尚未取得加密连接和聊天通道状态';
}
