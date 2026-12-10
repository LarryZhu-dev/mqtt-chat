import test from 'node:test';
import assert from 'node:assert/strict';
import { iceServers, readIce, saveIce } from '../services/iceSettings';

test('fresh tabs use independent STUN endpoints; explicit custom or host-only settings are preserved', t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  const storage = new Map<string,string>();
  Object.defineProperty(globalThis, 'sessionStorage', {configurable:true, value:{
    getItem:(key:string) => storage.get(key) ?? null,
    setItem:(key:string,value:string) => storage.set(key,value)
  }});
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'sessionStorage', original);
    else Reflect.deleteProperty(globalThis, 'sessionStorage');
  });

  const defaults = readIce();
  assert.deepEqual(iceServers(defaults), [
    {urls:'stun:stun.l.google.com:19302'},
    {urls:'stun:stun.cloudflare.com:3478'},
    {urls:'stun:stun.cloudflare.com:443'},
  ]);
  const localStun = 'stun:[2001:db8::1]:3478';
  saveIce({...defaults, stun:localStun});
  assert.deepEqual(iceServers(readIce()), [{urls:localStun}]);
  saveIce({...defaults, stun:''});
  assert.deepEqual(iceServers(readIce()), []);
  saveIce({...defaults,stun:localStun,turn:'turn:relay.example.test',username:'unused',credential:'unused'});
  assert.deepEqual(iceServers(readIce()), [{urls:localStun}]);
});
