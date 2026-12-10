import {test} from 'node:test';
import assert from 'node:assert/strict';
import {ChatDelivery} from '../services/chatDelivery';
import {RoomControl} from '../services/roomControl';
import {createInviteSecret} from '../services/signalingService';
import {roomUrl, readInvite, brokerAddress} from '../services/roomLinks';

test('delivery waits for all intended peers, binds ACKs, retries open targets and deduplicates messages',()=>{
  const sent:any[]=[], states:string[]=[], received:any[]=[];
  const chat=new ChatDelivery((peer,packet)=>{sent.push({peer,packet});return true;},m=>received.push(m),(_,s)=>states.push(s),()=>{});
  chat.opened('b');
  const message={id:'one',type:'text' as const,content:'test',senderId:'a',senderUsername:'A',timestamp:1,reactions:{},imageUrl:'blob:local'};
  chat.enqueue(message,['b','c']);
  assert.equal(sent[0].packet.message.imageUrl,undefined);
  chat.receive('x',{type:'chat:ack',id:'one'});
  chat.receive('b',{type:'chat:ack',id:'one'});
  assert.equal(states.at(-1),'waiting');
  chat.opened('c'); chat.closed('c'); chat.opened('c');
  chat.receive('c',{type:'chat:ack',id:'one'});
  assert.equal(states.at(-1),'delivered');
  chat.receive('b',sent[0].packet); assert.equal(received.length,1);
  chat.receive('a',sent[0].packet); chat.receive('a',sent[0].packet);
  assert.equal(received.length,2);
  assert.equal(sent.filter(s=>s.packet.type==='chat:ack').length,2);
});

test('invites expose only the broker endpoint in the query and bind private controls to their topic',async()=>{
  const secret=createInviteSecret();
  const room={id:'abc',topicName:'topic',isPublic:false,onlineCount:0,lastActivity:1,secret,
    customBroker:{host:'localhost',port:8084,path:'/mqtt',username:'user',password:'sensitive'}};
  const url=roomUrl(room,'https://example.test/?unrelated=true');
  const invite=readInvite(url)!;
  assert.equal(invite.secret,secret); assert.equal(url.search.includes(secret),false);
  assert.deepEqual(invite.broker,{host:'localhost',port:8084,path:'/mqtt'});
  assert.throws(()=>readInvite(new URL('https://example.test/?room=a#key=broken')));
  assert.throws(()=>brokerAddress({...room.customBroker,host:'user@invalid'}));
  const cipher=new RoomControl('abc',secret), data={sample:1};
  const wire=JSON.parse(await cipher.seal('presence',data));
  assert.deepEqual(await cipher.open('presence',wire),data);
  await assert.rejects(cipher.open('vote',wire));
  await assert.rejects(new RoomControl('abc',createInviteSecret()).open('presence',wire));
});
