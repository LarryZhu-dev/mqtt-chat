import test from 'node:test';
import assert from 'node:assert/strict';
import {fingerprint, encodeChunk, decodeChunk, payloadCapacity, validOffer, WINDOW} from '../services/fileProtocol';
import {FileStorage, TransferRecord} from '../services/fileStorage';
import {FileTransferService, TransferView} from '../services/fileTransferService';
import {setTimeout as delay} from 'node:timers/promises';

class TestDisk extends FileStorage {
  records = new Map<string,TransferRecord>();
  chunks = new Map<string,ArrayBuffer[]>();
  remaining = Infinity;
  async list(scope:string) { return [...this.records.values()].filter(r => r.scope === scope).map(r => structuredClone(r)); }
  async save(r:TransferRecord) { this.records.set(r.id,structuredClone(r)); }
  async open(r:TransferRecord) {
    if (r.size-r.offset > this.remaining) throw new Error('浏览器存储空间不足');
    const parts = this.chunks.get(r.id) ?? [];
    let position = 0;
    this.chunks.set(r.id,parts.filter(data => { const start = position; position += data.byteLength; return start < r.offset; }));
    r.backend = 'idb';
    return r.offset;
  }
  async flush() {}
  async closeFile() {}
  dispose() {}
  async write(r:TransferRecord,offset:number,data:ArrayBuffer) {
    const chunks = this.chunks.get(r.id)!;
    assert.equal(offset,chunks.reduce((sum,c) => sum+c.byteLength,0));
    chunks.push(data);
  }
  async content(r:TransferRecord) { return new File(this.chunks.get(r.id)!,r.name); }
  async forget(r:TransferRecord) { this.chunks.delete(r.id); this.records.delete(r.id); }
}

async function until(check:() => unknown) {
  const deadline = Date.now()+15000;
  while (!check()) {
    if (Date.now() >= deadline) assert.fail('等待传输状态超时');
    await delay(4);
  }
}
function pair() {
  const disks = [new TestDisk(),new TestDisk()];
  const views: TransferView[][] = [[],[]], errors: string[] = [], frames:number[] = [];
  const services: FileTransferService[] = [];
  let connected = true;
  const make = (i:number) => new FileTransferService({
    roomId:'test-room', localId:String(i), onChange:v => {views[i] = v;}, onError:e => errors.push(e), onImage:()=>{},
    transport:{
      send(_peer:string,packet:object) {
        if (!connected) return false;
        queueMicrotask(() => {if (connected) void services[1-i].receivePacket(String(i),structuredClone(packet));});
        return true;
      },
      async sendBinary(_peer:string,frame:ArrayBuffer) {
        await delay(1);
        if (!connected) throw new Error('连接中断');
        frames.push(decodeChunk(frame).offset);
        services[1-i].receiveBinary(String(i),frame);
      },
      maxMessageSize:()=> 2048
    }
  },disks[i]);
  services.push(make(0),make(1));
  const reopen = async () => { connected = true; await Promise.all(services.map((s,i) => s.peerOpened(String(1-i)))); };
  return {services,disks,views,errors,frames,reopen,
    disconnect() { connected=false; services.forEach((s,i) => s.peerClosed(String(1-i))); },
    reload(i:number) { services[i].dispose(); views[i] = []; services[i] = make(i); },
    dispose:() => services.forEach(s => s.dispose())
  };
}
const sample = (size:number) => {
  const bytes = new Uint8Array(size);
  for (let i=0;i<bytes.length;i++) bytes[i] = i % 241;
  return new File([bytes],'sample.bin',{type:'application/octet-stream',lastModified:123});
};

test('file frame enforces SCTP capacity, verifies block identity and rejects invalid metadata',async () => {
  const id = crypto.randomUUID(), capacity = payloadCapacity(2048), data = await sample(capacity).arrayBuffer();
  const frame = await encodeChunk(id,913,2,3*1024**3,data);
  assert.equal(frame.byteLength,2048);
  const block = decodeChunk(frame);
  assert.equal(block.id,id); assert.equal(block.index,2); assert.equal(block.offset,3*1024**3);
  assert.deepEqual(block.data,data);
  assert.throws(() => decodeChunk(frame.slice(0,20)));
  assert.throws(() => payloadCapacity(32));
  assert.equal(validOffer({name:'bad',mime:'x',modified:1,size:-10,fingerprint:'0'.repeat(64)}),false);
  const large = sample(4*1024**2+20);
  const changedTail = new Blob([large.slice(0,-1),new Uint8Array([255])]);
  assert.notEqual(await fingerprint(large),await fingerprint(changedTail));
});

test('ordered windows, pause, refresh on both sides, verified file reselection and durable resume',async t => {
  const p = pair(); t.after(p.dispose); await p.reopen();
  const file = sample(256*1024);
  await p.services[0].offer([file],['1']);
  await until(() => p.views[1].length);
  const id=p.views[1][0].id;
  assert.equal(p.frames.length,0);
  p.services[1].accept(id);
  await until(() => (p.disks[1].records.get(id)?.offset ?? 0)>0);
  p.services[1].pause(id);
  await until(() => p.disks.every(d => d.records.get(id)?.status==='paused'));
  const checkpoint=p.disks[1].records.get(id)!.offset;
  assert.ok(checkpoint>0 && checkpoint<file.size);
  p.disconnect(); p.reload(0); p.reload(1); await p.reopen();
  await until(() => p.views[0].some(v => v.needsFile));
  const wrong=new File([new Uint8Array(file.size)],file.name,{lastModified:file.lastModified});
  await p.services[0].reselect(id,wrong);
  assert.match(p.errors.at(-1)!,/不一致/);
  const before=p.frames.length;
  await p.services[0].reselect(id,file);
  await until(() => p.disks.every(d => d.records.get(id)?.status==='completed'));
  assert.ok(p.frames.slice(before).includes(checkpoint));
  const complete = p.disks[1].records.get(id)!;
  assert.equal(await fingerprint(await p.disks[1].content(complete)),await fingerprint(file));
  assert.ok(p.frames.length>WINDOW);
});

test('quota errors remain actionable, cancel deletes chunks, duplicate names get distinct IDs',async t => {
  const p=pair(); t.after(p.dispose); await p.reopen();
  const file=sample(1024);
  await p.services[0].offer([file,file],['1']);
  await until(() => p.views[1].length===2);
  const [a,b] = p.views[1];
  assert.notEqual(a.id,b.id);
  p.disks[1].remaining=0;
  p.services[1].accept(a.id);
  await until(() => p.disks[1].records.get(a.id)?.status==='failed');
  assert.match(p.disks[1].records.get(a.id)!.error!,/空间不足/);
  p.services[1].cancel(a.id);
  p.services[1].cancel(b.id,true);
  await until(() => p.disks.every(d => d.records.get(a.id)?.status==='cancelled' && d.records.get(b.id)?.status==='rejected'));
  assert.equal(p.disks[1].chunks.size,0);
});

test('duplicate chunks are discarded; wrong peer, out-of-order and corrupted chunks do not advance checkpoint',async t => {
  const store=new TestDisk(), signals: Record<string,any>[]=[];
  const service=new FileTransferService({
    roomId:'r',localId:'b',onError:()=>{},onChange:()=>{},onImage:()=>{},
    transport:{send:(_peer,packet) => { signals.push(packet); return true; },sendBinary:async()=>{},maxMessageSize:()=>2048}
  },store); t.after(()=>service.dispose());
  const file=sample(1024), id=crypto.randomUUID();
  const meta={name:file.name,size:file.size,mime:file.type,modified:file.lastModified,fingerprint:await fingerprint(file)};
  await service.receivePacket('a',{type:'file:offer',id,meta});
  await until(()=>store.records.has(id));
  service.accept(id);
  await until(()=>signals.some(s=>s.type==='file:ready'));
  const token=signals.at(-1)!.token;
  const data=await file.slice(0,256).arrayBuffer(), first=await encodeChunk(id,token,0,0,data);
  service.receiveBinary('unrelated',first); service.receiveBinary('a',first); service.receiveBinary('a',first);
  await until(()=>signals.some(s=>s.type==='file:ack'));
  assert.equal(store.chunks.get(id)!.length,1);
  service.receiveBinary('a',await encodeChunk(id,token,3,768,data));
  await until(()=>store.records.get(id)?.status==='failed');
  assert.equal(store.records.get(id)?.offset,0);
  service.resume(id);
  await until(()=>signals.filter(s=>s.type==='file:ready').length===2);
  const nextToken=signals.at(-1)!.token;
  const corrupt=await encodeChunk(id,nextToken,0,0,data);
  new Uint8Array(corrupt)[corrupt.byteLength-1]^=255;
  service.receiveBinary('a',corrupt);
  await until(()=>store.records.get(id)?.error?.includes('校验失败'));
});

test('unexpected disconnection resumes from the receiver checkpoint without requiring another acceptance',async t => {
  const p=pair(); t.after(p.dispose); await p.reopen();
  const file=sample(256*1024);
  await p.services[0].offer([file],['1']);
  await until(()=>p.views[1].length);
  const id=p.views[1][0].id; p.services[1].accept(id);
  await until(()=>(p.disks[1].records.get(id)?.offset ?? 0)>0);
  p.disconnect();
  await until(()=>p.disks[1].records.get(id)?.status==='interrupted');
  const checkpoint=p.disks[1].records.get(id)!.offset;
  const before=p.frames.length;
  await p.reopen();
  await until(()=>p.disks.every(d=>d.records.get(id)?.status==='completed'));
  assert.ok(p.frames.slice(before).includes(checkpoint));
  assert.equal(await fingerprint(await p.disks[1].content(p.disks[1].records.get(id)!)),await fingerprint(file));
});

test('empty file finishes after explicit acceptance and whole-file verification',async t => {
  const p=pair(); t.after(p.dispose); await p.reopen();
  await p.services[0].offer([sample(0)],['1']);
  await until(()=>p.views[1].length);
  const id=p.views[1][0].id;
  p.services[1].accept(id);
  await until(()=>p.disks.every(d=>d.records.get(id)?.status==='completed'));
  assert.equal(p.frames.length,0);
});
