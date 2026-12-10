import { type Browser, type Page } from '@playwright/test';
export { test, expect } from '@playwright/test';

export async function chatContext(browser: Browser, name: string, rememberBroker = true) {
  const context = await browser.newContext({ignoreHTTPSErrors:true, permissions:['camera','microphone','clipboard-read','clipboard-write']});
  const broker = {host:'127.0.0.1',port:Number(process.env.MQTT_CHAT_TEST_PORT),path:'/mqtt'};
  await context.addInitScript(({broker,name,password,rememberBroker})=>{
    localStorage.setItem('emqx_chat_user',JSON.stringify({username:name,avatarColor:'#9ad'}));
    if (rememberBroker) localStorage.setItem('emqx_chat_custom_broker',JSON.stringify({...broker,username:'browser',password}));
    sessionStorage.setItem('mqtt-chat.ice',JSON.stringify({stun:'',turn:'',username:'',credential:''}));
    // Isolate the public lobby watcher too, so tests generate no public broker traffic.
    const Native = window.WebSocket;
    window.WebSocket = class extends Native {
      constructor(url:string|URL,protocols?:string|string[]) {
        super(String(url).startsWith('wss://broker.emqx.io:8084/') ? 'wss://127.0.0.1:'+broker.port+'/mqtt' : url, protocols);
      }
    };
  },{broker,name,password:process.env.MQTT_CHAT_TEST_PASSWORD!,rememberBroker});
  return { context, broker };
}

export async function openRoom(browser:Browser,roomId:string,name:string,secret?:string,customBroker=true):Promise<Page> {
  const {context,broker}=await chatContext(browser,name);
  const page = await context.newPage();
  const url = new URL(process.env.MQTT_CHAT_TEST_URL!);
  url.searchParams.set('room',roomId);
  if (customBroker) url.searchParams.set('b',Buffer.from(JSON.stringify(broker)).toString('base64'));
  if (secret) url.hash='key='+secret;
  await page.goto(url.href);
  await page.getByRole('button',{name:'连接诊断，信令已连接',exact:true}).waitFor({timeout:30000});
  return page;
}
