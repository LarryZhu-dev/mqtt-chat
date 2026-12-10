import test from 'node:test';
import assert from 'node:assert/strict';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {NetworkPanel} from '../components/NetworkPanel';
import type {PeerSnapshot} from '../services/peerManager';

test('both candidate rows remain available while waiting and when only one side reports addresses', t => {
  const original = Object.getOwnPropertyDescriptor(globalThis,'sessionStorage');
  Object.defineProperty(globalThis,'sessionStorage',{configurable:true,value:{getItem:()=>null}});
  t.after(()=>{
    if (original) Object.defineProperty(globalThis,'sessionStorage',original);
    else Reflect.deleteProperty(globalThis,'sessionStorage');
  });
  const peer: PeerSnapshot = {id:'phone',state:'Connecting',detail:'正在联系对方设备',protocol:'',open:false};
  const render = (snapshot:PeerSnapshot) => renderToStaticMarkup(createElement(NetworkPanel,{
    peers:[snapshot],users:new Map(),signalingReady:true,close(){},retry(){},apply(){}
  }));
  const waiting=render(peer);
  assert.match(waiting,/直连地址类型/);
  assert.match(waiting,/尚未观测到本机直连地址/);
  assert.match(waiting,/尚未确认对方的直连地址/);
  const discovered=render({...peer,localDirectPaths:'UDP 设备接口'});
  assert.match(discovered,/UDP 设备接口/);
  assert.match(discovered,/尚未确认对方的直连地址/);
});
