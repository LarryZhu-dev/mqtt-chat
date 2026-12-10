import test from 'node:test';
import assert from 'node:assert/strict';
import {describeChatTransport,describeIceChecks} from '../services/iceChecks.ts';

function report(...rows: {id:string; type:string; [key:string]:unknown}[]) {
  return new Map(rows.map(row => [row.id,row])) as unknown as RTCStatsReport;
}
const pair = {id:'private-pair-id',type:'candidate-pair',localCandidateId:'local-id',remoteCandidateId:'remote-id'};

test('candidate discovery, checks, succeeded and transport selection have distinct evidence', () => {
  assert.equal(describeIceChecks(),'尚未取得线路检查统计');
  assert.equal(describeIceChecks(report({id:'l',type:'local-candidate',address:'10.0.0.2'})),
    '浏览器尚未报告候选地址对');
  assert.match(describeIceChecks(report({...pair,state:'waiting'})),/等待线路检查/);
  assert.match(describeIceChecks(report({...pair,state:'in-progress'})),/正在检查/);
  assert.match(describeIceChecks(report({...pair,state:'succeeded',nominated:true})),/检查成功，浏览器尚未报告选定/);
  assert.equal(describeIceChecks(report({...pair,state:'succeeded'},
    {id:'t',type:'transport',selectedCandidatePairId:pair.id})), '浏览器已选定通信线路');
  assert.equal(describeIceChecks(report({...pair,state:'succeeded',selected:true})), '浏览器已选定通信线路');
  assert.equal(describeIceChecks(report({...pair,state:'failed',selected:true})), '此前选用的线路检查已失败');
});

test('missing counters and inbound requests are never used to infer a reply to local checks', () => {
  const unanswered={...pair,state:'in-progress',requestsSent:3,responsesReceived:0,requestsReceived:8,responsesSent:8};
  assert.match(describeIceChecks(report(unanswered)),/尚未收到应答/);
  assert.match(describeIceChecks(report({...unanswered,state:'failed'})),/均失败，本机发出的检查未收到应答/);
  assert.doesNotMatch(describeIceChecks(report(unanswered,{...pair,id:'hidden-counters',state:'in-progress'})),/未收到应答/);
  assert.match(describeIceChecks(report({...unanswered,responsesReceived:1})),/已收到线路检查应答/);
  assert.doesNotMatch(describeIceChecks(report({...unanswered,requestsSent:undefined})),/未收到应答/);
});

test('DTLS, SCTP and the room channel reflect their own reported states', () => {
  const pc = (dtls:string,sctp:string) => ({sctp:{state:sctp,transport:{state:dtls}}} as RTCPeerConnection);
  assert.equal(describeChatTransport({} as RTCPeerConnection),'尚未取得加密连接和聊天通道状态');
  assert.equal(describeChatTransport(pc('failed','closed')),'加密连接失败 · 数据传输连接已关闭');
  const channel={readyState:'connecting'} as RTCDataChannel;
  assert.equal(describeChatTransport(pc('connected','connected'),channel),'加密连接已建立 · 数据传输连接已建立 · 聊天通道正在打开');
});
