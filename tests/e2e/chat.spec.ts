import mqtt from 'mqtt';
import {test,expect,openRoom,chatContext} from './fixture';
import {createInviteSecret} from '../../services/signalingService';
import type {Page} from '@playwright/test';

async function checkPeer(page:Page, name?:string) {
  await page.getByRole('button',{name:/^连接诊断，/}).click();
  const dialog=page.getByRole('dialog',{name:'连接诊断'});
  if (name) {
    const route=dialog.locator('.peer-route').filter({has:page.getByText(name,{exact:true})});
    await expect(route).toContainText(/Direct|Relay|Connected/,{timeout:30000});
  } else {
    await expect(dialog.getByText('等待其他成员加入房间')).toBeVisible();
  }
  await dialog.getByRole('button',{name:'关闭'}).click();
}

test.afterEach(async ({browser})=>{ await Promise.all(browser.contexts().map(context=>context.close())); });

test('private chat uses directed encrypted MQTT signaling and DataChannel receipts',async({browser})=>{
  const id = 'chat'+Date.now();
  const secret = createInviteSecret();
  const packets:{topic:string;body:string;retain:boolean}[]=[];
  const monitor = await mqtt.connectAsync('mqtt://127.0.0.1:'+process.env.MQTT_CHAT_TEST_TCP,{protocolVersion:5});
  monitor.on('message',(topic,payload,packet)=>packets.push({topic,body:payload.toString(),retain:packet.retain}));
  await monitor.subscribeAsync('darkmqtt/room/'+id+'/#');
  try {
    const a=await openRoom(browser,id,'Alice',secret);
    await expect(a.getByRole('button',{name:'连接诊断，等待其他成员加入，信令已连接'})).toBeVisible();
    const msg = 'private-'+crypto.randomUUID();
    await a.getByPlaceholder('发送消息...').fill(msg);
    await a.getByTitle('发送',{exact:true}).click();
    await expect(a.getByText('等待连接',{exact:false})).toBeVisible();
    const b=await openRoom(browser,id,'Bob',secret);
    await expect(b.locator('.bubble').getByText(msg,{exact:true})).toBeVisible({timeout:30000});
    await expect(a.locator('.msg-timestamp')).toContainText('已送达');
    await expect(a.getByRole('button',{name:/^连接诊断，P2P 已连接/})).toBeVisible();
    await b.locator('.bubble').click({button:'right'});
    await b.getByRole('button',{name:'👍',exact:true}).click();
    await expect(a.locator('.reaction-pill')).toContainText('👍');
    await b.locator('.bubble').click({button:'right'});
    await b.getByRole('button',{name:'引用回复'}).click();
    await b.getByPlaceholder('发送消息...').fill('@Alice 收到');
    await b.getByTitle('发送',{exact:true}).click();
    await expect(a.locator('.message-mentioned .reply-context')).toContainText(msg);
    await a.getByRole('button',{name:/^连接诊断，/}).click();
    const diagnostics = a.getByRole('dialog',{name:'连接诊断'});
    await expect(diagnostics.locator('.peer-route')).toHaveCount(1);
    await expect(diagnostics.locator('.peer-route')).toContainText(/UDP|TCP/i,{timeout:15000});
    console.log('Selected peer route:',await diagnostics.locator('.peer-route').innerText());
    await diagnostics.getByLabel('关闭',{exact:true}).click();
    const wrong=await openRoom(browser,id,'Other',createInviteSecret());
    await expect(wrong.getByRole('alert')).toContainText('密钥不匹配');
    await checkPeer(wrong);
    await b.getByTitle('退出房间').click();
    await checkPeer(a);
    await expect(a.getByRole('button',{name:'连接诊断，等待其他成员加入，信令已连接'})).toBeVisible();
    const signals=packets.filter(p=>p.topic.includes('/signal/'));
    expect(signals.length).toBeGreaterThan(2);
    expect(signals.every(p=>!p.retain)).toBe(true);
    for(const p of packets){
      expect(p.topic).toMatch(/\/(presence|config|vote|signal\/[\w-]+)$/);
      for(const value of [msg,secret,'@Alice','candidate:','v=0','Alice','👍']) expect(p.body).not.toContain(value);
    }
  } finally { await monitor.endAsync(); }
});


test('public discovery, veto and private key rotation through a room vote',async({browser})=>{
  const id='vote'+Date.now();
  const a=await openRoom(browser,id,'Host',undefined,false);
  const b=await openRoom(browser,id,'Guest',undefined,false);
  await checkPeer(a,'Guest');
  const lobby=await b.context().newPage();
  await lobby.goto(process.env.MQTT_CHAT_TEST_URL!);
  await expect(lobby.locator('.room-list-item').getByRole('heading',{name:id})).toBeVisible({timeout:12000});
  const propose=async(page:typeof a,state:string)=>{
    await page.getByTitle('设置',{exact:true}).click();
    await page.getByRole('button',{name:'申请更改为 '+state}).click();
  };
  await propose(a,'私密');
  await b.getByRole('button',{name:'否决',exact:true}).click();
  await expect(a.locator('.vote-overlay')).toHaveCount(0);
  await propose(a,'私密');
  await b.getByRole('button',{name:'同意',exact:true}).click();
  await a.getByRole('button',{name:'同意',exact:true}).click();
  await expect(a).toHaveURL(/#key=/); await expect(b).toHaveURL(a.url());
  await checkPeer(a,'Guest');
  await expect(lobby.locator('.room-list-item').getByRole('heading',{name:id})).toHaveCount(0,{timeout:18000});
  await b.getByPlaceholder('发送消息...').fill('投票后仍可通信');
  await b.getByTitle('发送',{exact:true}).click();
  await expect(a.locator('.bubble')).toContainText('投票后仍可通信');
  await propose(b,'公开');
  await a.getByRole('button',{name:'同意',exact:true}).click();
  await b.getByRole('button',{name:'同意',exact:true}).click();
  await expect(b).not.toHaveURL(/#key=/); await expect(a).toHaveURL(b.url());
  await expect(lobby.locator('.room-list-item').getByRole('heading',{name:id})).toBeVisible({timeout:15000});
  await checkPeer(a,'Guest');
});


test('a new custom-broker invitee can authenticate from the lobby',async({browser})=>{
  const secret=createInviteSecret();
  const host=await openRoom(browser,'auth'+Date.now(),'Host',secret);
  const {context}=await chatContext(browser,'Guest',false);
  const page=await context.newPage();
  await page.goto(host.url());
  const modal=page.locator('.modal-content').filter({hasText:'连接自定义房间'});
  await modal.getByPlaceholder('用户名',{exact:true}).fill('browser');
  await modal.getByPlaceholder('密码',{exact:true}).fill('incorrect');
  await modal.getByRole('button',{name:'确认并连接'}).click();
  await expect(modal.getByText(/Broker 拒绝认证|MQTT 连接失败/)).toBeVisible({timeout:18000});
  await modal.getByPlaceholder('密码',{exact:true}).fill(process.env.MQTT_CHAT_TEST_PASSWORD!);
  await modal.getByRole('button',{name:'确认并连接'}).click();
  await checkPeer(page,'Host');
  expect(new URL(page.url()).hash).toBe('#key='+secret);
  expect(Buffer.from(new URL(page.url()).searchParams.get('b')!,'base64').toString()).not.toMatch(/password|username/);
});


test('changing ICE settings keeps waiting messages and the current room session',async({browser})=>{
  const id='ice'+Date.now();
  const a=await openRoom(browser,id,'Alice');
  await a.getByPlaceholder('发送消息...').fill('等待目标成员');
  await a.getByTitle('发送',{exact:true}).click();
  const configure=async()=>{
    await a.getByRole('button',{name:/^连接诊断，/}).click();
    const dialog=a.getByRole('dialog',{name:'连接诊断'});
    await dialog.getByText('配置 STUN / TURN',{exact:true}).click();
    await dialog.getByLabel('STUN 地址',{exact:true}).fill('stun:127.0.0.1:53479');
    await dialog.getByRole('button',{name:'保存并重新连接'}).click();
    await expect(dialog).toHaveCount(0);
  };
  await configure();
  const b=await openRoom(browser,id,'Bob');
  await expect(b.locator('.bubble')).toHaveText('等待目标成员',{timeout:30000});
  await expect(a.locator('.msg-timestamp')).toContainText('已送达');
  await configure();
  await a.getByPlaceholder('发送消息...').fill('更新路径后仍可发送');
  await a.getByTitle('发送',{exact:true}).click();
  await expect(b.locator('.bubble').last()).toHaveText('更新路径后仍可发送',{timeout:30000});
});
