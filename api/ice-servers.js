// Only short-lived client credentials leave this Vercel Function.
export async function GET(request) {
  const env = process.env;
  const headers = { 'Cache-Control': 'no-store', Vary: 'Origin' };
  if (env.VITE_ENABLE_RELAY !== 'true') return new Response(null, {status:204, headers});
  const origin = request?.headers.get('Origin');
  if (origin && origin !== new URL(request.url).origin) {
    if (origin !== env.APP_ORIGIN) return new Response(null, {status:403, headers});
    headers['Access-Control-Allow-Origin'] = origin;
  }
  const ttl = 3600;
  if (env.TURN_KEY_ID || env.TURN_KEY_API_TOKEN) {
    if (!env.TURN_KEY_ID || !env.TURN_KEY_API_TOKEN) return new Response(null, {status:503, headers});
    try {
      const url = 'https://rtc.live.cloudflare.com/v1/turn/keys/' + encodeURIComponent(env.TURN_KEY_ID) + '/credentials/generate-ice-servers';
      const upstream = await fetch(url, {
        method:'POST', headers:{Authorization:'Bearer ' + env.TURN_KEY_API_TOKEN,'Content-Type':'application/json'},
        body:JSON.stringify({ttl}), signal:AbortSignal.timeout(4000), redirect:'error', cache:'no-store'
      });
      if (upstream.ok) {
        const {iceServers} = await upstream.json();
        if (Array.isArray(iceServers) && iceServers.some(s => [s?.urls].flat().some(url => typeof url === 'string' && /^turns?:/i.test(url))))
          return Response.json({iceServers,ttl}, {headers});
      }
    } catch { /* Do not expose provider errors or credentials in responses. */ }
    return new Response(null, {status:503, headers});
  }
  if (!env.TURN_URLS && !env.TURN_SHARED_SECRET) return new Response(null, {status:204, headers});
  const urls = (env.TURN_URLS || '').split(/[\s,]+/).filter(Boolean);
  if (!env.TURN_SHARED_SECRET || !urls.length || urls.some(url => !/^turns?:[^\s/?#@]+(?:\?transport=(?:udp|tcp))?$/i.test(url))) {
    return new Response(null, {status:503, headers});
  }
  const username = `${Math.floor(Date.now() / 1000) + ttl}:${crypto.randomUUID()}`;
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', encoder.encode(env.TURN_SHARED_SECRET),
    {name:'HMAC', hash:'SHA-1'}, false, ['sign']);
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(username));
  const credential = btoa(String.fromCharCode(...new Uint8Array(signature)));
  return Response.json({iceServers:[{urls,username,credential}],ttl}, {headers});
}
