import React from 'react';
import { FileTransferService, TransferView } from '../services/fileTransferService';

const labels: Record<TransferView['status'],string> = {
  preparing:'正在校验原文件', offered:'等待接收', active:'传输中', paused:'已暂停', interrupted:'等待重新连接',
  reselect:'等待选择原文件', verifying:'正在校验接收文件', completed:'传输完成', cancelled:'已取消', rejected:'已拒绝', failed:'传输失败'
};
function bytes(value: number) {
  const units = ['B','KiB','MiB','GiB','TiB','PiB'];
  const index = Math.min(units.length-1,Math.floor(Math.log(Math.max(1,value))/Math.log(1024)));
  return (value / 1024 ** index).toFixed(index === 0 ? 0 : 1) + ' ' + units[index];
}
const actionStyle: React.CSSProperties = {border:'1px solid var(--bg-hover)',borderRadius:8,padding:'4px 9px',
  background:'var(--bg-input)',color:'var(--accent-text)',cursor:'pointer',fontSize:12};
interface Props { service: FileTransferService | null; items:TransferView[]; names:Record<string,string> }
export function TransferPanel({service,items,names}:Props) {
  if (!service || !items.length) return null;
  return <section aria-label="文件传输" style={{maxHeight:'31vh',overflow:'auto',padding:'6px 14px',borderTop:'1px solid var(--bg-hover)'}}>
    {items.map(item => {
      const outgoing = item.direction === 'send';
      const member = names[item.peer] || item.peer;
      const complete = item.status === 'completed';
      const ended = complete || item.status === 'rejected' || item.status === 'cancelled';
      const offered = !outgoing && !item.accepted && !ended;
      const canResume = ['paused','interrupted','failed'].includes(item.status) && !item.needsFile && !offered;
      const eta = item.speed > 0 ? Math.ceil((item.size-item.offset)/item.speed) : null;
      return <article key={item.id} style={{margin:'6px auto',padding:'8px 12px',borderRadius:12,maxWidth:960,
        background:'var(--bg-surface)',fontSize:12,color:'var(--text-secondary)'}}>
        <div style={{display:'flex',alignItems:'baseline',justifyContent:'space-between',gap:8}}>
          <strong style={{overflowWrap:'anywhere',color:'var(--text-primary)'}}>{item.name}</strong>
          <span style={{flexShrink:0}}>{labels[item.status]}</span>
        </div>
        <div style={{overflowWrap:'anywhere'}}>{outgoing ? '我 → '+member : member+' → 我'} · {item.mime || '二进制文件'} · {bytes(item.size)}</div>
        <progress aria-label={item.name+' 传输进度'} style={{width:'100%',accentColor:'var(--accent)'}}
          max={item.size || 1} value={item.size ? item.offset : Number(complete)}/>
        <div>{bytes(item.offset)} / {bytes(item.size)}
          {item.status === 'active' && <> · {bytes(item.speed)}/s{eta !== null && ' · 约 '+eta+' 秒'}</>}</div>
        {item.error && <div role="status">{item.error}</div>}
        <div style={{display:'flex',gap:6,flexWrap:'wrap',alignItems:'center',marginTop:4}}>
          {offered && <><button style={actionStyle} onClick={() => service.accept(item.id)}>接收</button>
            <button style={actionStyle} onClick={() => service.cancel(item.id,true)}>拒绝</button></>}
          {item.status === 'active' && <button style={actionStyle} onClick={() => service.pause(item.id)}>暂停</button>}
          {canResume && <button style={actionStyle} onClick={() => service.resume(item.id)}>继续</button>}
          {item.needsFile && <label style={actionStyle}>重新选择原文件<input style={{maxWidth:175}} type="file"
            aria-label="重新选择原文件" onChange={e => { const file = e.currentTarget.files?.[0]; e.currentTarget.value='';
            if (file) void service.reselect(item.id,file); }}/></label>}
          {!ended && !offered && <button style={actionStyle} onClick={() => service.cancel(item.id)}>取消</button>}
          {complete && item.url && <a style={actionStyle} href={item.url} download={item.name}>保存文件</a>}
          {ended && <button style={actionStyle} onClick={() => service.remove(item.id)}>移除{complete && !outgoing ? '本地文件' : '记录'}</button>}
        </div>
      </article>;
    })}
  </section>;
}
