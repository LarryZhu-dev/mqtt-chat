/// <reference types="vite/client" />

export const siteRelayEndpoint = import.meta.env?.VITE_ICE_SERVERS_URL ||
  (import.meta.env?.BASE_URL ?? '/') + 'api/ice-servers';

export function hasTurn(servers: RTCIceServer[]) {
  return servers.some(server => [server.urls].flat().some(url => /^turns?:/i.test(url)));
}

interface RelayLease { servers: RTCIceServer[]; ttl: number }

export async function requestSiteRelay(endpoint: string, signal: AbortSignal): Promise<RelayLease | null> {
  const response = await fetch(endpoint, {signal, cache:'no-store', credentials:'same-origin', referrerPolicy:'no-referrer', redirect:'error'});
  if (response.status === 404 || response.status === 204) return null;
  if (!response.ok) throw new Error('站点备用线路暂时不可用');
  // Some static hosts serve the SPA entry point for missing routes.
  if (response.headers.get('Content-Type')?.includes('text/html')) return null;
  const {iceServers, ttl} = await response.json();
  if (!Number.isInteger(ttl) || ttl < 30 || ttl > 86400 || !Array.isArray(iceServers)) {
    throw new Error('站点备用线路配置无效');
  }
  const servers: RTCIceServer[] = [];
  for (const server of iceServers) {
    const entries = [server?.urls].flat().filter(url => typeof url === 'string');
    const stun = entries.filter(url => /^stuns?:[^\s/@#?]+$/i.test(url));
    if (stun.length) servers.push({urls:stun});
    const urls = entries.filter(url => /^turns?:[^\s/@#?]+(?:\?transport=(?:tcp|udp))?$/i.test(url));
    if (urls.length && typeof server.username === 'string' && server.username && typeof server.credential === 'string' && server.credential)
      servers.push({urls, username:server.username, credential:server.credential});
  }
  if (!hasTurn(servers)) throw new Error('站点备用线路配置无效');
  return {servers,ttl};
}

/** Keeps temporary credentials in memory for the lifetime of one room. */
export class SiteRelay {
  servers: RTCIceServer[] = [];
  private active?: AbortController;
  private timer?: ReturnType<typeof setTimeout>;
  private expiresAt = 0;

  constructor(private apply: (servers:RTCIceServer[]) => void) {}

  start() {
    if (this.active) return;
    this.active = new AbortController();
    void this.refresh(this.active.signal);
  }

  private async refresh(lifetime: AbortSignal) {
    const request = new AbortController();
    const abort = () => request.abort();
    lifetime.addEventListener('abort',abort,{once:true});
    const deadline = setTimeout(abort,5000);
    let next = 15000;
    try {
      const lease = await requestSiteRelay(siteRelayEndpoint,request.signal);
      if (lifetime.aborted) return;
      if (!lease) {
        if (this.servers.length) this.apply([]);
        this.servers = [];
        return;
      }
      this.apply(lease.servers);
      this.servers = lease.servers;
      this.expiresAt = Date.now() + lease.ttl * 1000;
      next = Math.floor(lease.ttl * 750);
    } catch {
      if (!lifetime.aborted && this.servers.length && Date.now() >= this.expiresAt) {
        this.servers = [];
        try { this.apply([]); } catch { /* Keep direct connections running if the local configuration changed. */ }
      }
    } finally {
      clearTimeout(deadline);
      lifetime.removeEventListener('abort',abort);
    }
    if (!lifetime.aborted) this.timer = setTimeout(() => { void this.refresh(lifetime); }, next);
  }

  stop() {
    this.active?.abort();
    this.active = undefined;
    clearTimeout(this.timer);
    this.servers = [];
  }
}
