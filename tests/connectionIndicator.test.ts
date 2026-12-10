import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ConnectionIndicator } from '../components/ConnectionIndicator';
import type { PeerSnapshot } from '../services/peerManager';

const checking: PeerSnapshot = {id:'a',state:'Connecting',detail:'等待对方应答',protocol:'',open:false};
const direct: PeerSnapshot = {id:'b',state:'IPv6 P2P Direct',detail:'',protocol:'UDP',open:true};
const failed: PeerSnapshot = {...checking,state:'Failed'};
const interrupted: PeerSnapshot = {...checking,state:'Disconnected'};

function check(signaling: boolean | null, peers: PeerSnapshot[], tone: string, label: string) {
  const html = renderToStaticMarkup(createElement(ConnectionIndicator,{signaling,peers,onClick() {}}));
  assert.ok(html.includes('connection-' + tone + '"'), html);
  const description = '连接诊断，' + label + (signaling ? '，信令已连接' : '');
  assert.ok(html.includes('aria-label="' + description + '"'), html);
  assert.ok(html.includes('title="' + description + '"'), html);
}

test('the icon follows the data channel from discovery through negotiation, connection and failure', () => {
  check(null,[], 'pending','正在连接房间信令');
  check(true,[], 'idle','等待其他成员加入');
  check(true,[checking], 'pending','等待对方应答');
  check(true,[direct], 'connected','P2P 已连接 · IPv6 P2P Direct');
  check(true,[failed], 'error','P2P 连接失败');
  check(true,[interrupted], 'error','P2P 连接中断');
});

test('partial connectivity and a signaling outage have distinct accessible descriptions', () => {
  check(true,[direct,checking], 'warning','部分 P2P 通道可用，其他成员正在连接');
  check(true,[direct,failed], 'warning','部分 P2P 通道可用，部分成员连接失败');
  check(false,[direct], 'warning','P2P 仍可通信，信令中断');
  check(false,[], 'error','房间信令不可用');
});
