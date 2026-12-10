import test from 'node:test';
import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {setImmediate as settle} from 'node:timers/promises';
import {GET} from '../api/ice-servers.js';
import {SiteRelay, requestSiteRelay} from '../services/siteRelay';

const site = new Request('https://chat.example.test/api/ice-servers');
const urls = ['turn:relay.example.test:3478?transport=udp','turns:relay.example.test:443?transport=tcp'];
function relayEnv(t: import('node:test').TestContext, values:Record<string,string>) {
  for (const name of ['VITE_ENABLE_RELAY','TURN_URLS','TURN_SHARED_SECRET','TURN_KEY_ID','TURN_KEY_API_TOKEN','APP_ORIGIN']) {
    const previous=process.env[name];
    if (name in values) process.env[name]=values[name]; else delete process.env[name];
    t.after(()=>{if(previous===undefined) delete process.env[name]; else process.env[name]=previous;});
  }
}

test('the direct-only site never contacts a TURN provider even if credentials exist', async t=>{
  relayEnv(t,{TURN_KEY_ID:'unused',TURN_KEY_API_TOKEN:'unused'});
  const fetch=t.mock.method(globalThis,'fetch');
  assert.equal((await GET(site)).status,204);
  assert.equal(fetch.mock.callCount(),0);
});

test('the site issues temporary TURN REST credentials without exposing the shared secret', async t => {
  const secret=crypto.randomUUID();
  relayEnv(t,{VITE_ENABLE_RELAY:'true',TURN_URLS:urls.join(' '),TURN_SHARED_SECRET:secret});
  const issued=await GET(site);
  assert.equal(issued.headers.get('Cache-Control'),'no-store');
  const data=await issued.json();
  const [server]=data.iceServers;
  assert.deepEqual(server.urls,urls);
  assert.ok(Number(server.username.split(':')[0]) > Date.now()/1000);
  assert.equal(server.credential,createHmac('sha1',secret).update(server.username).digest('base64'));
  assert.equal(JSON.stringify(data).includes(secret),false);
});

test('the Vercel endpoint obtains managed credentials and the client accepts UDP and TLS routes', async t => {
  const token=crypto.randomUUID();
  relayEnv(t,{VITE_ENABLE_RELAY:'true',TURN_KEY_ID:'test-key',TURN_KEY_API_TOKEN:token});
  const iceServers=[{urls:['stun:relay.example.test:3478']},{urls,username:'temporary',credential:'lease'}];
  t.mock.method(globalThis,'fetch',async(input:string,init:RequestInit)=>{
    if(input===site.url) return GET(site);
    assert.match(input,/\/test-key\/credentials\/generate-ice-servers$/);
    assert.equal(new Headers(init.headers).get('Authorization'),'Bearer '+token);
    assert.equal(init.method,'POST');
    return Response.json({iceServers});
  });
  const lease=await requestSiteRelay(site.url,new AbortController().signal);
  assert.deepEqual(lease,{servers:iceServers,ttl:3600});
  assert.equal(JSON.stringify(lease).includes(token),false);
});

test('site relay loads and renews automatically and stops when the room closes',async t=>{
  t.mock.timers.enable({apis:['setTimeout','Date']});
  let loads=0;
  t.mock.method(globalThis,'fetch',async()=>Response.json({iceServers:[{urls,username:'u',credential:String(++loads)}],ttl:40}));
  const installed:RTCIceServer[][]=[];
  const relay=new SiteRelay(s=>installed.push(s));
  relay.start(); relay.start();
  await settle();
  assert.equal(installed[0][0].credential,'1');
  t.mock.timers.tick(30000);
  await settle();
  assert.equal(installed[1][0].credential,'2');
  relay.stop();
  t.mock.timers.tick(60000);
  assert.equal(loads,2);
});

test('a static deployment or an unconfigured endpoint leaves direct ICE available', async t=>{
  relayEnv(t,{});
  const absent=await GET(site);
  assert.equal(absent.status,204);
  for (const response of [absent,new Response(null,{status:404}),new Response('<html>',{headers:{'Content-Type':'text/html'}})]) {
    const fetch=t.mock.method(globalThis,'fetch',async()=>response);
    assert.equal(await requestSiteRelay(site.url,new AbortController().signal),null);
    fetch.mock.restore();
  }
});
