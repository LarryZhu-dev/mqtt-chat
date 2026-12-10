import { test, expect, openRoom } from './fixture';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { Browser, Page } from '@playwright/test';

async function peers(browser: Browser) {
  const room = randomUUID().replaceAll('-','');
  const a = await openRoom(browser,room,'Sender');
  const b = await openRoom(browser,room,'Receiver');
  await a.getByPlaceholder('发送消息...').fill('文件通道检查');
  await a.getByPlaceholder('发送消息...').press('Enter');
  await expect(b.getByText('文件通道检查',{exact:true})).toBeVisible({timeout:40000});
  return {a,b};
}
const card = (page:Page,name:string) => page.getByRole('article').filter({has:page.getByText(name,{exact:true})});
const input = (page:Page) => page.locator('input[type=file][multiple]');
async function hashFile(path:string) {
  const hash=createHash('sha256');
  for await (const bytes of createReadStream(path)) hash.update(bytes);
  return hash.digest('hex');
}
test('附件分块落盘，暂停、刷新双方并重新选择原文件后继续',async ({browser}) => {
  test.setTimeout(120000);
  const {a,b}=await peers(browser);
  try {
    const buffer=Buffer.alloc(16*1024**2);
    for (let i=0;i<buffer.length;i++) buffer[i]=i%241;
    const file={name:'windowed.bin',mimeType:'application/octet-stream',buffer};
    // Keep mtime stable across selection using the same physical source file.
    const dir=await mkdtemp(join(tmpdir(),'mqtt-chat-e2e-'));
    const path=join(dir,file.name);
    try {
      const source=await open(path,'w');
      try { await source.writeFile(buffer); } finally { await source.close(); }
      await input(a).setInputFiles(path);
      const recv=card(b,file.name), send=card(a,file.name);
      await recv.getByRole('button',{name:'接收',exact:true}).click();
      await expect.poll(() => recv.getByRole('progressbar').getAttribute('value').then(Number)).toBeGreaterThan(0);
      await recv.getByRole('button',{name:'暂停',exact:true}).click();
      await expect(send.getByText('已暂停')).toBeVisible();
      const checkpoint=Number(await recv.getByRole('progressbar').getAttribute('value'));
      expect(checkpoint).toBeGreaterThan(0); expect(checkpoint).toBeLessThan(buffer.length);
      await Promise.all([a.reload(),b.reload()]);
      await expect(send.getByLabel('重新选择原文件')).toBeVisible();
      await expect(recv.getByRole('progressbar')).toHaveAttribute('value',String(checkpoint));
      await send.getByLabel('重新选择原文件').setInputFiles(path);
      await expect(recv.getByText('传输完成',{exact:true})).toBeVisible({timeout:85000});
      await expect(send.getByText('传输完成',{exact:true})).toBeVisible();
      const downloadEvent=b.waitForEvent('download');
      await recv.getByRole('link',{name:'保存文件'}).click();
      const download=await downloadEvent;
      expect(await hashFile((await download.path())!)).toBe(createHash('sha256').update(buffer).digest('hex'));
      const backend=await b.evaluate(async () => {
        const root=await navigator.storage.getDirectory();
        const inbox=await root.getDirectoryHandle('mqtt-chat-transfers');
        const sizes:number[]=[];
        for await (const entry of (inbox as any).values()) sizes.push((await entry.getFile()).size);
        return sizes;
      });
      expect(backend).toContain(buffer.length);
    } finally { await rm(dir,{recursive:true,force:true}); }
  } finally { await Promise.all([a.context().close(),b.context().close()]); }
});

test('同一次选择可识别多张图片和普通附件，接收图片后可打开灯箱',async ({browser}) => {
  const {a,b}=await peers(browser);
  try {
    await input(a).evaluate(async (input:HTMLInputElement) => {
      const canvas=document.createElement('canvas'); canvas.width=100; canvas.height=80;
      const context=canvas.getContext('2d')!; context.fillStyle='#37a48f'; context.fillRect(0,0,100,80);
      const blob=await new Promise<Blob>(resolve=>canvas.toBlob(b=>resolve(b!),'image/png'));
      const data=new DataTransfer(); data.items.add(new File([blob],'photo.png',{type:'image/png'}));
      data.items.add(new File([blob],'second.PNG'));
      data.items.add(new File(['notes'],'notes.txt',{type:'text/plain'}));
      data.items.add(new File(['unreadable image'],'invalid.png',{type:'image/png'}));
      input.files=data.files; input.dispatchEvent(new Event('change',{bubbles:true}));
    });
    await expect(a.getByRole('img',{name:'photo.jpg',exact:true})).toBeVisible();
    await expect(a.getByRole('img',{name:'second.jpg',exact:true})).toBeVisible();
    for (const name of ['notes.txt','invalid.png']) await expect(card(b,name)).toBeVisible();
    await a.getByPlaceholder('发送消息...').fill('图片说明');
    await a.getByPlaceholder('发送消息...').press('Enter');
    await expect(b.locator('.bubble').getByText('图片说明',{exact:true})).toHaveCount(1);
    await expect(card(b,'second.jpg')).toBeVisible();
    await card(b,'photo.jpg').getByRole('button',{name:'接收',exact:true}).click();
    await expect(card(b,'photo.jpg').getByText('传输完成')).toBeVisible();
    const photo=b.getByRole('img',{name:'Content',exact:true});
    await expect(photo).toHaveAttribute('src',/^blob:/);
    expect(await photo.evaluate((img:HTMLImageElement)=>img.naturalWidth)).toBe(100);
    await photo.click();
    await expect(b.getByAltText('Full size')).toBeVisible();
  } finally { await Promise.all([a.context().close(),b.context().close()]); }
});

test('超过 1 GiB 的文件通过 DataChannel 传输并完整落盘',async ({browser}) => {
  test.skip(!process.env.P2P_LARGE_FILE,'设置 P2P_LARGE_FILE=1 执行 1025 MiB 实际传输，需要可用磁盘空间');
  test.setTimeout(20*60*1000);
  const {a,b}=await peers(browser);
  const dir=await mkdtemp(join(tmpdir(),'mqtt-chat-gib-')), path=join(dir,'large.bin');
  const size=1025*1024**2;
  try {
    const source=await open(path,'w');
    try {
      await source.truncate(size); await source.write(Buffer.from('mqtt-chat-begin'),0,15,0);
      await source.write(Buffer.from('mqtt-chat-end'),0,13,size-13);
    } finally { await source.close(); }
    await input(a).setInputFiles(path);
    const recv=card(b,'large.bin');
    await recv.getByRole('button',{name:'接收',exact:true}).click({timeout:120000});
    await expect(recv.getByText('传输完成',{exact:true})).toBeVisible({timeout:17*60*1000});
    await expect(card(a,'large.bin').getByText('传输完成',{exact:true})).toBeVisible({timeout:15000});
    const downloading=b.waitForEvent('download');
    await recv.getByRole('link',{name:'保存文件'}).click();
    const downloaded=await downloading;
    expect(await hashFile((await downloaded.path())!)).toBe(await hashFile(path));
  } finally {
    await Promise.all([a.context().close(),b.context().close()]);
    await rm(dir,{recursive:true,force:true});
  }
});

test('接收端空间不足时提示原因，释放空间后可使用 IndexedDB 接收并下载',async ({browser}) => {
  const {a,b}=await peers(browser);
  try {
    await b.evaluate(() => {
      Object.defineProperty(navigator.storage,'getDirectory',{value:undefined,configurable:true});
      Object.defineProperty(navigator.storage,'estimate',{value:async () => ({usage:100,quota:100}),configurable:true});
    });
    const data=Buffer.from('IndexedDB fallback saves the original bytes.');
    await input(a).setInputFiles({name:'small.txt',mimeType:'text/plain',buffer:data});
    const recv=card(b,'small.txt');
    await recv.getByRole('button',{name:'接收',exact:true}).click();
    await expect(recv.getByText(/浏览器存储空间不足/)).toBeVisible();
    await b.evaluate(()=>Reflect.deleteProperty(navigator.storage,'estimate'));
    await recv.getByRole('button',{name:'接收',exact:true}).click();
    await expect(recv.getByText('传输完成',{exact:true})).toBeVisible();
    const downloaded=b.waitForEvent('download');
    await recv.getByRole('link',{name:'保存文件'}).click();
    expect(await hashFile((await (await downloaded).path())!)).toBe(createHash('sha256').update(data).digest('hex'));
  } finally { await Promise.all([a.context().close(),b.context().close()]); }
});

test('360 与 390 像素视口可操作聊天工具栏、输入框和长文件名传输卡片',async ({browser}) => {
  const {a,b}=await peers(browser);
  const devices=[{page:a,width:360,height:740},{page:b,width:390,height:844}];
  try {
    for (const {page,width,height} of devices) {
      await page.setViewportSize({width,height});
      const emoji = page.getByRole('button',{name:'表情',exact:true});
      await emoji.click();
      const trigger = (await emoji.boundingBox())!;
      const picker = page.locator('.emoji-picker-container');
      const panel = (await picker.boundingBox())!;
      expect(Math.abs(panel.x-trigger.x)).toBeLessThan(2);
      expect(panel.y+panel.height).toBeLessThanOrEqual(trigger.y);
      expect(panel.x+panel.width).toBeLessThanOrEqual(width);
      await picker.getByRole('button',{name:'😀',exact:true}).click();
      await expect(page.getByPlaceholder('发送消息...')).toHaveValue('😀');
      await page.keyboard.press('Escape');
      await expect(picker).toHaveCount(0);
      await page.getByRole('button',{name:/^连接诊断，/}).click();
      await page.getByRole('dialog',{name:'连接诊断'}).getByRole('button',{name:'关闭'}).click();
      await page.getByTitle('视频通话').click();
      await page.getByRole('dialog',{name:'通话'}).getByRole('button',{name:'取消'}).click();
      await page.getByPlaceholder('发送消息...').fill('手机消息 '+width);
      await page.getByTitle('发送',{exact:true}).click();
      await expect((page===a ? b : a).getByText('手机消息 '+width,{exact:true})).toBeVisible();
    }
    const filename='long-filename-'.repeat(9)+'attachment.txt';
    const chooser=a.waitForEvent('filechooser');
    await a.getByRole('button',{name:'发送图片或文件',exact:true}).click();
    await (await chooser).setFiles({name:filename,mimeType:'text/plain',buffer:Buffer.from('mobile transfer')});
    const receiveCard=card(b,filename);
    await receiveCard.getByRole('button',{name:'接收',exact:true}).click();
    await expect(receiveCard.getByRole('link',{name:'保存文件'})).toBeVisible();
    for (const {page,width,height} of devices) {
      const geometry=await page.evaluate(() => {
        const controls=[...document.querySelectorAll<HTMLElement>('.chat-header button,.input-area-content button,.input-area-content textarea,article button,article a')];
        const row=document.querySelector('.composer-row')!;
        const centers=[...row.querySelectorAll('button,textarea')].map(control=>{
          const box=control.getBoundingClientRect(); return box.y+box.height/2;
        });
        return {centerSpread:Math.max(...centers)-Math.min(...centers),documentWidth:document.documentElement.scrollWidth,inputWidth:document.querySelector('textarea')!.getBoundingClientRect().width,
          outside:controls.filter(el=>{
            const box=el.getBoundingClientRect();
            return box.width>0 && (box.x< -1 || box.right>innerWidth+1 || box.y< -1 || box.bottom>innerHeight+1);
          }).map(el=>el.title||el.textContent||el.getAttribute('aria-label'))};
      });
      expect(geometry,{message:width+'×'+height+' 控件几何边界'}).toMatchObject({documentWidth:width,outside:[]});
      expect(geometry.inputWidth).toBeGreaterThanOrEqual(80);
      expect(geometry.centerSpread).toBeLessThan(1);
    }
  } finally { await Promise.all([a.context().close(),b.context().close()]); }
});
