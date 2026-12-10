import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as settle } from 'node:timers/promises';
import { MqttService } from '../services/mqttService';
import { RoomSession } from '../services/roomSession';
import { FileStorage } from '../services/fileStorage';
import type {PresencePayload} from '../types';

test('room signaling becomes ready after subscription and join, and resumes attempts on reconnect', async t => {
  const originalStorage = Object.getOwnPropertyDescriptor(globalThis,'sessionStorage');
  Object.defineProperty(globalThis,'sessionStorage',{configurable:true,value:{getItem:()=>null}});
  t.after(() => {
    if (originalStorage) Object.defineProperty(globalThis,'sessionStorage',originalStorage);
    else Reflect.deleteProperty(globalThis,'sessionStorage');
  });
  t.mock.method(FileStorage.prototype,'list',async () => []);
  const originalConnection = globalThis.RTCPeerConnection;
  class PeerConnection {
    connectionState = 'new';
    getStats() { return Promise.resolve(new Map()); }
    close() { this.connectionState = 'closed'; }
  }
  globalThis.RTCPeerConnection = PeerConnection as unknown as typeof RTCPeerConnection;
  t.after(() => { globalThis.RTCPeerConnection = originalConnection; });
  let callbacks: Parameters<MqttService['setCallbacks']>[0];
  let onConnect: () => void;
  t.mock.method(MqttService.prototype,'setCallbacks',value => { callbacks = value; });
  t.mock.method(MqttService.prototype,'connect',value => { onConnect = value; });
  const subscriptions: Array<{grant:() => void; deny:() => void}> = [];
  const joins: Array<() => void> = [];
  t.mock.method(MqttService.prototype,'joinRoom',() => new Promise<void>((grant,deny) => subscriptions.push({grant,deny})));
  t.mock.method(MqttService.prototype,'sendPresence',() => new Promise<void>(r => joins.push(r)));
  const publish = t.mock.method(MqttService.prototype,'sendSignal',async () => {});
  const will = t.mock.method(MqttService.prototype,'makeWill');
  const ready: boolean[] = [];
  const noop = () => {};
  const room = new RoomSession({clientId:'local',username:'Local',avatarBase64:null},
    {id:'room',topicName:'room',isPublic:true,onlineCount:0,lastActivity:0},
    {connected:value => ready.push(value),users:noop,peers:noop,config:noop,vote:noop,privacy:noop,
      message:noop,delivery:noop,reaction:noop,transfers:noop,image:noop,vip:noop,error:noop});
  t.after(() => { callbacks.onConnectionChange!(false); room.dispose(); });
  const retry = t.mock.method(room.peers,'retry');
  await room.start();
  assert.equal(will.mock.calls[0].arguments[0].type,'signal-offline');
  const connect = () => { callbacks.onConnectionChange!(true); onConnect(); };
  connect();
  assert.deepEqual(ready,[]);
  subscriptions.shift()!.deny();
  await settle();
  assert.deepEqual(ready,[false]); // A connected broker can deny room subscriptions.
  callbacks.onConnectionChange!(false);
  connect();
  subscriptions.shift()!.grant();
  await settle();
  assert.equal(ready.at(-1),false);
  joins.shift()!();
  await settle();
  assert.equal(ready.at(-1),true);
  const presence = (id:string,type:PresencePayload['type']) => callbacks.onPresence!({
    type,roomId:'room',sessionId:id+'-session',joinedAt:1,user:{clientId:id,username:id,avatarBase64:null}
  });
  presence('peer','heartbeat');
  presence('active','heartbeat');
  const active = room.peers.getConnection('active')!;
  Object.assign(active,{connectionState:'connected'});
  active.ondatachannel!.call(active,{channel:{label:'room',readyState:'open',close:noop}} as unknown as RTCDataChannelEvent);
  presence('active','signal-offline');
  assert.equal(room.peers.getConnection('active'),active);
  await settle();
  publish.mock.resetCalls();
  callbacks.onConnectionChange!(false);
  connect();
  callbacks.onConnectionChange!(false);
  connect();
  subscriptions.shift()!.grant(); // Delayed SUBACK from the previous transport.
  await settle();
  assert.equal(joins.length,0);
  assert.equal(retry.mock.callCount(),0);
  subscriptions.shift()!.grant();
  await settle();
  joins.shift()!();
  await settle();
  assert.equal(ready.at(-1),true);
  assert.ok(retry.mock.calls.some(c => c.arguments[0] === 'peer'));
  assert.ok(publish.mock.calls.some(c => c.arguments[0] === 'peer'));
  assert.ok(publish.mock.calls.every(c => c.arguments[0] !== 'active'));
  assert.equal(room.peers.getConnection('active'),active);
  presence('active','leave');
  assert.equal(room.peers.getConnection('active'),undefined);
});

test('publishing a signal on an offline MQTT transport reports failure',async () => {
  const mqtt = new MqttService('local');
  mqtt.configureRoom('room');
  await assert.rejects(mqtt.sendSignal('peer',{}),/MQTT/);
});
