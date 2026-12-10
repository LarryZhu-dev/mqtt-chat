export function addressFamily(address: unknown) {
  if (typeof address !== 'string') return 0;
  if (/^[\da-f:]+(?:%[\w.-]+)?$/i.test(address) && address.includes(':')) return 6;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(address)) return 4;
  return 0;
}

export function fragments(sdp?: string) {
  return new Set(Array.from((sdp || '').matchAll(/^a=ice-ufrag:([^\r\n]+)/gm), match => match[1]));
}

export function candidateFragment(candidate: string | undefined, usernameFragment?: string | null) {
  return usernameFragment || candidate?.match(/\sufrag\s+(\S+)/i)?.[1];
}

/** One direction of a PeerConnection. Retain only display categories for its active ICE credentials. */
export class IcePathEvidence {
  private credentials = new Set<string>();
  private labels = new Set<string>();
  private rotated = false;
  generation = '';

  observeDescription(sdp?: string) {
    const active = fragments(sdp);
    const key = [...active].sort().join('\n');
    if (key !== this.generation) {
      this.rotated ||= !!this.generation;
      this.generation = key;
      this.credentials = active;
      this.labels.clear();
    }
    for (const match of (sdp ?? '').matchAll(/^a=(candidate:[^\r\n]+)/gm)) this.observeLine(match[1]);
  }

  observeLine(line?: string, usernameFragment?: string | null) {
    if (!line?.startsWith('candidate:')) return;
    const fields = line.trim().split(/\s+/);
    if (fields.length < 8 || fields[6] !== 'typ') return;
    const fragment = candidateFragment(line,usernameFragment);
    if (fragment && this.credentials.size && !this.credentials.has(fragment)) return;
    this.add(fields[7],fields[4],fields[2]);
  }

  observeStat(row: {candidateType?:string; address?:string; ip?:string; protocol?:string; usernameFragment?:string}) {
    // A stats report may still contain untagged candidates from before an ICE restart.
    if (row.usernameFragment ? this.credentials.size && !this.credentials.has(row.usernameFragment) : this.rotated) return;
    this.add(row.candidateType,row.address ?? row.ip,row.protocol);
  }

  private add(type: unknown, address: unknown, protocol: unknown) {
    const kind = type === 'host' ? '设备接口' : type === 'srflx' ? 'STUN 映射' : type === 'prflx' ? '连通检查发现的地址' : '';
    if (!kind) return;
    const version = addressFamily(address);
    const transport = typeof protocol === 'string' && /^(udp|tcp)$/i.test(protocol) ? protocol.toUpperCase() : '';
    this.labels.add([version ? 'IPv' + version : '', transport, kind].filter(Boolean).join(' '));
  }

  summary() { return [...this.labels].sort().join('、'); }
}

export function observedDirectPaths(stats?: RTCStatsReport, local = new IcePathEvidence(), remote = new IcePathEvidence()) {
  stats?.forEach(candidate => {
    if (candidate.type === 'local-candidate') local.observeStat(candidate);
    if (candidate.type === 'remote-candidate') remote.observeStat(candidate);
  });
  return {localDirectPaths:local.summary(), remoteDirectPaths:remote.summary()};
}
