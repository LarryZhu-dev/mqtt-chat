import { decodeChunk, encodeChunk, fingerprint, payloadCapacity, toHex, uuidPattern, validOffer, WINDOW } from './fileProtocol';
import type { FileOffer } from './fileProtocol';
import { FileStorage } from './fileStorage';
import type { TransferRecord, TransferStatus } from './fileStorage';

export interface TransferView extends TransferRecord {
  speed: number;
  url?: string;
  needsFile: boolean;
}
interface Options {
  roomId: string;
  localId: string;
  transport: {
    send(peer: string, packet: object): boolean;
    sendBinary(peer: string, frame: ArrayBuffer): Promise<void>;
    maxMessageSize(peer: string): number;
  };
  onChange(items: TransferView[]): void;
  onImage(peer: string, messageId: string, url: string): void;
  onError(message: string): void;
}
interface Run {
  record: TransferRecord;
  file?: File;
  url?: string;
  token: number;
  index: number;
  next: number;
  inflight: number[];
  pumping: boolean;
  queued: number;
  tasks: Promise<void>;
  speed: number;
  sampleTime: number;
  sampleOffset: number;
  lastActivity: number;
}
const terminal = (status: TransferStatus) => ['completed','cancelled','rejected'].includes(status);
const describe = (e: unknown) => e instanceof Error ? e.message : '文件传输失败';
const IDLE_MS = 60_000;
const VERIFY_IDLE_MS = 10 * 60_000;
const FILE_LIMIT = 128;
const offerData = (r: FileOffer): FileOffer => ({
  name:r.name, mime:r.mime, size:r.size, modified:r.modified, fingerprint:r.fingerprint,
  ...(r.imageMessageId ? {imageMessageId:r.imageMessageId} : {})
});
function runFor(record: TransferRecord): Run {
  return {record, token:0, index:0, next:record.offset, inflight:[], pumping:false, queued:0,
    tasks:Promise.resolve(), speed:0, sampleTime:Date.now(), sampleOffset:record.offset,lastActivity:Date.now()};
}

export class FileTransferService {
  private readonly scope: string;
  private readonly runs = new Map<string,Run>();
  private readonly online = new Set<string>();
  private readonly ready: Promise<void>;
  private readonly ticker: ReturnType<typeof setInterval>;
  private repaint?: ReturnType<typeof setTimeout>;
  private closed = false;

  constructor(private readonly options: Options, private readonly store = new FileStorage()) {
    this.scope = JSON.stringify([options.roomId, options.localId]);
    this.ready = this.restore().catch(e => {
      if (!this.closed) options.onError('无法读取文件传输记录：' + describe(e));
    });
    this.ticker = setInterval(() => {
      for (const run of this.runs.values()) {
        const timeout = run.record.status === 'active' ? IDLE_MS :
          run.record.direction === 'send' && run.record.status === 'verifying' ? VERIFY_IDLE_MS : Infinity;
        if (Date.now() - run.lastActivity > timeout) {
          this.enqueue(run, () => this.fail(run,new Error('文件传输超时，请继续重试')));
        }
      }
    }, 5000);
  }

  private async restore() {
    const records = await this.store.list(this.scope);
    if (this.closed) return;
    for (const r of records) {
      if (!terminal(r.status) && r.status !== 'paused') {
        r.status = r.direction === 'send' ? 'reselect' : r.accepted ? 'interrupted' : 'offered';
      }
      const run = runFor(r);
      this.runs.set(r.id,run);
      if (r.direction === 'receive' && r.status === 'completed') {
        try { await this.publishContent(run); }
        catch (e) { r.status = 'failed'; r.error = describe(e); }
      }
    }
    this.emit();
  }

  private emit() {
    if (this.closed || this.repaint) return;
    this.repaint = setTimeout(() => {
      this.repaint = undefined;
      this.options.onChange([...this.runs.values()].reverse().map(run => ({
        ...run.record, url:run.url, speed: run.record.status === 'active' ? run.speed : 0,
        needsFile: run.record.direction === 'send' && !run.file && !terminal(run.record.status)
      })));
    }, 80);
  }

  private send(run: Run, type: string, extra: object = {}) {
    return !this.closed && this.options.transport.send(run.record.peer,{type:'file:' + type,id:run.record.id,...extra});
  }
  private enqueue(run: Run, task: () => Promise<void> | void) {
    if (this.closed) return;
    run.tasks = run.tasks.then(async () => {
      if (!this.closed && this.runs.get(run.record.id) === run) await task();
    }).catch(e => this.fail(run,e)).catch(() => {});
  }
  private reset(run: Run) {
    run.token = 0;
    run.pumping = false;
    run.inflight = [];
    run.speed = 0;
    run.sampleTime = run.lastActivity = Date.now();
    run.sampleOffset = run.next = run.record.offset;
    run.index = 0;
  }
  private async fail(run: Run, error: unknown) {
    if (this.closed || terminal(run.record.status)) return;
    this.reset(run);
    run.record.status = 'failed';
    run.record.error = describe(error);
    this.emit();
    this.send(run,'error');
    await this.store.closeFile(run.record).catch(() => {});
    await this.store.save(run.record);
  }
  private async save(run: Run) { await this.store.save(run.record); this.emit(); }
  private advance(run: Run, offset: number) {
    run.record.offset = offset;
    run.lastActivity = Date.now();
    const elapsed = run.lastActivity - run.sampleTime;
    if (elapsed >= 400) {
      run.speed = Math.max(0,1000 * (offset-run.sampleOffset) / elapsed);
      run.sampleOffset = offset;
      run.sampleTime = run.lastActivity;
    }
    this.emit();
  }

  async offer(files: File[], peers: string[], imageMessageId?: string) {
    await this.ready;
    if (!peers.length) { this.options.onError('请等待其他成员上线后再发送文件'); return; }
    for (const file of files) {
      if (this.closed) return;
      const targets = [...new Set(peers)];
      if (targets.length + this.runs.size > FILE_LIMIT) {
        this.options.onError('文件记录已满，请移除已经结束的传输'); return;
      }
      const transfers = targets.map(peer => {
        const id = crypto.randomUUID();
        const record: TransferRecord = {id,scope:this.scope,peer,storageKey:crypto.randomUUID(),
          direction:'send',status:'preparing',offset:0,accepted:false,name:file.name,size:file.size,
          mime:file.type,modified:file.lastModified,fingerprint:'',imageMessageId};
        const run = runFor(record);
        run.file = file;
        this.runs.set(id,run);
        return run;
      });
      this.emit();
      try {
        const hash = await fingerprint(file,() => this.closed || transfers.every(t => terminal(t.record.status)));
        for (const run of transfers) {
          if (this.closed || terminal(run.record.status)) continue;
          run.record.fingerprint = hash;
          if (!validOffer(run.record)) throw new Error('文件元数据不符合传输限制');
          run.record.status = this.online.has(run.record.peer) ? 'offered' : 'interrupted';
          await this.save(run);
          this.announce(run);
        }
      } catch (e) {
        for (const run of transfers) await this.fail(run,e).catch(() => {});
      }
    }
  }

  private announce(run: Run) {
    if (!run.file || !run.record.fingerprint || !this.online.has(run.record.peer)) return;
    if (!this.send(run,'offer',{meta:offerData(run.record)})) {
      this.enqueue(run,() => this.suspend(run,'failed','文件邀请发送失败，请在数据通道可用后继续'));
    }
  }

  async peerOpened(peer: string) {
    this.online.add(peer);
    await this.ready;
    if (this.closed || !this.online.has(peer)) return;
    for (const run of this.runs.values()) {
      const r = run.record;
      if (r.peer !== peer) continue;
      this.enqueue(run, async () => {
        if (r.status === 'cancelled' || r.status === 'rejected') this.send(run,r.status);
        else if (r.status === 'paused') this.send(run,'pause');
        else if (r.direction === 'send' && !terminal(r.status)) this.announce(run);
      });
    }
  }

  peerClosed(peer: string) {
    this.online.delete(peer);
    for (const run of this.runs.values()) {
      if (run.record.peer !== peer || !['active','offered','verifying'].includes(run.record.status)) continue;
      this.enqueue(run,async () => {
        if (terminal(run.record.status) || run.record.status === 'paused') return;
        this.reset(run);
        run.record.status = 'interrupted';
        await this.store.closeFile(run.record);
        await this.save(run);
      });
    }
  }

  async receivePacket(peer: string, value: unknown) {
    await this.ready;
    if (this.closed || !value || typeof value !== 'object') return;
    const p = value as {type:string; id:string; meta?:unknown; token?:number; offset?:number};
    if (typeof p.type !== 'string' || typeof p.id !== 'string' || !uuidPattern.test(p.id)) return;
    let run = this.runs.get(p.id);
    if (!run) {
      if (p.type !== 'file:offer' || !validOffer(p.meta)) return;
      if (this.runs.size >= FILE_LIMIT ||
          [...this.runs.values()].filter(r => r.record.peer === peer && !terminal(r.record.status)).length >= 32) {
        this.options.transport.send(peer,{type:'file:error',id:p.id,reason:'capacity'});
        return;
      }
      const fresh = runFor({...offerData(p.meta),id:p.id,scope:this.scope,peer,storageKey:crypto.randomUUID(),
        direction:'receive',status:'offered',offset:0,accepted:false});
      this.runs.set(p.id,fresh);
      this.enqueue(fresh,() => this.save(fresh));
      return;
    }
    if (run.record.peer !== peer) return;
    const r = run.record;
    this.enqueue(run,async () => {
      if (p.type === 'file:offer') {
        if (r.direction !== 'receive' || !validOffer(p.meta) ||
          JSON.stringify(offerData(p.meta)) !== JSON.stringify(offerData(r))) return;
        if (r.status === 'completed') this.send(run,'done',{hash:r.fingerprint});
        else if (r.status === 'paused') this.send(run,'pause');
        else if (terminal(r.status)) this.send(run,r.status);
        else if (r.accepted && r.status !== 'active') await this.receiveFromCheckpoint(run);
        return;
      }
      if (terminal(r.status)) return;
      switch (p.type) {
        case 'file:ready':
          if (r.direction !== 'send' || !run.file || !p.token || !Number.isSafeInteger(p.token) ||
              !Number.isSafeInteger(p.offset) || p.offset! < 0 || p.offset! > r.size) return;
          if (r.status === 'paused') { this.send(run,'pause'); return; }
          this.reset(run);
          r.accepted = true;
          run.sampleOffset = r.offset = run.next = p.offset!;
          run.token = p.token;
          r.status = 'active';
          r.error = undefined;
          await this.save(run);
          this.pump(run);
          break;
        case 'file:ack':
          if (r.direction !== 'send' || p.token !== run.token || r.status !== 'active' ||
              !Number.isSafeInteger(p.offset) || p.offset! <= r.offset || !run.inflight.includes(p.offset!)) return;
          run.inflight = run.inflight.filter(end => end > p.offset!);
          this.advance(run,p.offset!);
          // The receiver owns the durable checkpoint and supplies it on each reconnect.
          this.pump(run);
          break;
        case 'file:verifying':
          if (r.direction !== 'send' || r.status !== 'active' || p.token !== run.token || r.offset !== r.size) return;
          r.status = 'verifying';
          run.lastActivity = Date.now();
          this.emit();
          break;
        case 'file:done':
          if (r.direction !== 'send' || !r.accepted || (value as {hash?:string}).hash !== r.fingerprint) return;
          this.reset(run);
          r.offset = r.size; r.status = 'completed'; run.file = undefined;
          await this.save(run);
          break;
        case 'file:pause':
          await this.suspend(run,'paused');
          break;
        case 'file:resume':
          if (!r.accepted && r.direction === 'receive') return;
          if (r.direction === 'receive') await this.receiveFromCheckpoint(run);
          else if (run.file) { r.status = 'offered'; await this.save(run); this.announce(run); }
          break;
        case 'file:rejected':
          if (r.direction === 'send') await this.end(run,'rejected');
          break;
        case 'file:cancelled':
          await this.end(run,'cancelled');
          break;
        case 'file:error':
          await this.suspend(run,'failed',(value as {reason?:string}).reason === 'capacity' ?
            '对方的文件记录或待处理传输已满，请稍后继续' : '对方暂停了传输，请检查连接或存储后继续');
          break;
      }
    });
  }

  private async receiveFromCheckpoint(run: Run) {
    const r = run.record;
    this.reset(run);
    r.offset = await this.store.open(r);
    run.next = run.sampleOffset = r.offset;
    run.token = crypto.getRandomValues(new Uint32Array(1))[0] || 1;
    r.status = 'active'; r.accepted = true; r.error = undefined;
    await this.save(run);
    if (!this.send(run,'ready',{offset:r.offset,token:run.token})) {
      await this.suspend(run,'interrupted'); return;
    }
    if (r.offset === r.size) await this.finishReceive(run);
  }

  receiveBinary(peer: string, frame: ArrayBuffer) {
    if (this.closed) return;
    let chunk: ReturnType<typeof decodeChunk>;
    try { chunk = decodeChunk(frame); } catch { return; }
    const run = this.runs.get(chunk.id);
    if (!run || run.record.peer !== peer || run.record.direction !== 'receive' ||
        run.record.status !== 'active' || run.token !== chunk.token) return;
    if (run.queued >= WINDOW * 2) {
      if (run.queued === WINDOW * 2) {
        run.queued++;
        this.enqueue(run,async () => { run.queued--; await this.fail(run,new Error('传输窗口溢出')); });
      }
      return;
    }
    run.queued++;
    this.enqueue(run,async () => {
      try {
        if (run.record.status !== 'active' || run.token !== chunk.token) return;
        if (chunk.offset < run.next && chunk.index < run.index) {
          this.send(run,'ack',{offset:run.record.offset,token:run.token}); return;
        }
        if (chunk.offset !== run.next || chunk.index !== run.index || chunk.offset + chunk.data.byteLength > run.record.size)
          throw new Error('文件块顺序异常，请从已保存的位置继续');
        const hash = toHex(new Uint8Array(await crypto.subtle.digest('SHA-256',chunk.data)));
        if (hash !== chunk.hash) throw new Error('文件块校验失败，请继续以重传');
        const end = chunk.offset + chunk.data.byteLength;
        await this.store.write(run.record,chunk.offset,chunk.data);
        run.next = end; run.index++; run.lastActivity = Date.now();
        if (run.index % (WINDOW / 2) === 0 || end === run.record.size) {
          await this.store.flush(run.record);
          this.advance(run,end);
          await this.save(run);
          this.send(run,'ack',{token:run.token,offset:end});
          if (end === run.record.size) await this.finishReceive(run);
        }
      } finally { run.queued--; }
    });
  }

  private pump(run: Run) {
    if (run.pumping || run.record.status !== 'active' || !run.file) return;
    run.pumping = true;
    const token = run.token, file = run.file, r = run.record;
    const current = () => !this.closed && run.token === token && r.status === 'active';
    const sendWindow = async () => {
      const capacity = payloadCapacity(this.options.transport.maxMessageSize(r.peer));
      while (current() && run.next < file.size && run.inflight.length < WINDOW) {
        const offset = run.next;
        const data = await file.slice(offset,offset+capacity).arrayBuffer();
        if (data.byteLength !== Math.min(capacity, file.size - offset)) throw new Error('原文件读取不完整');
        const frame = await encodeChunk(r.id,token,run.index,offset,data);
        if (!current()) return;
        run.next += data.byteLength; run.index++; run.inflight.push(run.next);
        await this.options.transport.sendBinary(r.peer,frame);
      }
    };
    void sendWindow().catch(e => {
      if (current()) this.enqueue(run,() => this.fail(run,e));
    }).finally(() => { if (run.token === token) run.pumping = false; });
  }

  private async finishReceive(run: Run) {
    const r = run.record;
    r.status = 'verifying'; this.emit();
    this.send(run,'verifying',{token:run.token});
    await this.store.closeFile(r);
    const file = await this.store.content(r);
    if (file.size !== r.size || await fingerprint(file,() => this.closed) !== r.fingerprint) {
      r.offset = 0;
      throw new Error('完整文件校验失败，请继续以重新接收');
    }
    if (this.closed) return;
    r.status = 'completed';
    await this.save(run);
    await this.publishContent(run,file);
    this.send(run,'done',{hash:r.fingerprint});
  }

  private async publishContent(run: Run, content?: File) {
    const r = run.record;
    const file = content ?? await this.store.content(r);
    if (this.closed) return;
    // The browser wraps an on-disk File without reading its complete contents into JS memory.
    run.url = URL.createObjectURL(file.slice(0,file.size,r.imageMessageId ? 'image/jpeg' : 'application/octet-stream'));
    if (r.imageMessageId) this.options.onImage(r.peer,r.imageMessageId,run.url);
    this.emit();
  }

  private async suspend(run: Run, status: TransferStatus, error?: string) {
    this.reset(run);
    run.record.status = status; run.record.error = error;
    await this.store.closeFile(run.record);
    await this.save(run);
  }
  private async end(run: Run, status: 'rejected'|'cancelled') {
    this.reset(run);
    const r = run.record;
    r.status = status; r.error = undefined; run.file = undefined;
    await this.store.closeFile(r);
    await this.store.forget(r);
    r.backend = undefined;
    await this.save(run);
  }

  accept(id: string) {
    const run = this.runs.get(id);
    if (run?.record.direction === 'receive' && !run.record.accepted && !terminal(run.record.status))
      this.enqueue(run,() => this.receiveFromCheckpoint(run));
  }
  pause(id: string) {
    const run = this.runs.get(id);
    if (run && run.record.status === 'active')
      this.enqueue(run,async () => { this.send(run,'pause'); await this.suspend(run,'paused'); });
  }
  resume(id: string) {
    const run = this.runs.get(id);
    if (!run || terminal(run.record.status)) return;
    this.enqueue(run,async () => {
      if (run.record.direction === 'send') {
        if (!run.file) return;
        run.record.status = 'offered'; run.record.error = undefined; await this.save(run);
        this.send(run,'resume'); this.announce(run);
      } else if (run.record.accepted) {
        // Release a user pause on both participants before publishing the fresh receive token.
        this.send(run,'resume'); await this.receiveFromCheckpoint(run);
      }
    });
  }
  cancel(id: string, reject = false) {
    const run = this.runs.get(id);
    if (!run || terminal(run.record.status)) return;
    const status = reject ? 'rejected' : 'cancelled';
    this.enqueue(run,async () => { this.send(run,status); await this.end(run,status); });
  }
  async reselect(id: string, file: File) {
    const run = this.runs.get(id);
    if (!run || run.record.direction !== 'send' || terminal(run.record.status)) return;
    const r = run.record;
    try {
      if (file.name !== r.name || file.size !== r.size || file.lastModified !== r.modified ||
          await fingerprint(file,() => this.closed || terminal(r.status)) !== r.fingerprint)
        throw new Error('所选文件与原文件的元数据或内容校验值不一致');
      if (this.closed || terminal(r.status)) return;
      run.file = file; this.resume(id);
    } catch (e) { if (!this.closed) this.options.onError(describe(e)); }
  }
  remove(id: string) {
    const run = this.runs.get(id);
    if (!run || !terminal(run.record.status)) return;
    this.enqueue(run,async () => {
      try {
        await this.store.forget(run.record);
        if (run.url && !run.record.imageMessageId) URL.revokeObjectURL(run.url);
        else if (run.url) this.imageUrls.add(run.url);
        this.runs.delete(id); this.emit();
      } catch (e) { this.options.onError(describe(e)); }
    });
  }
  private readonly imageUrls = new Set<string>();
  dispose() {
    this.closed = true;
    clearInterval(this.ticker); clearTimeout(this.repaint);
    for (const run of this.runs.values()) if (run.url) URL.revokeObjectURL(run.url);
    for (const url of this.imageUrls) URL.revokeObjectURL(url);
    this.store.dispose();
    this.runs.clear(); this.online.clear();
  }
}
