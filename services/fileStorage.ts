import type { FileOffer } from './fileProtocol';

export type TransferStatus = 'preparing' | 'offered' | 'active' | 'paused' | 'interrupted' | 'reselect' | 'verifying' | 'completed' | 'cancelled' | 'rejected' | 'failed';
export type Backend = 'opfs' | 'idb';
export interface TransferRecord extends FileOffer {
  scope: string;
  id: string;
  peer: string;
  direction: 'send' | 'receive';
  status: TransferStatus;
  offset: number;
  accepted: boolean;
  storageKey: string;
  backend?: Backend;
  error?: string;
}
const FALLBACK_LIMIT = 32 * 1024 * 1024;
const requestValue = <T>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});
const committed = (tx: IDBTransaction) => new Promise<void>((resolve, reject) => {
  tx.oncomplete = () => resolve();
  tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('无法保存文件状态'));
});
const rangeFor = (key: string) => IDBKeyRange.bound([key, 0], [key, Number.MAX_SAFE_INTEGER]);

export class FileStorage {
  private database?: Promise<IDBDatabase>;
  private worker?: Worker;
  private serial = 0;
  private callbacks = new Map<number, {resolve(v: number | undefined):void; reject(e: Error):void}>();
  private closed = false;

  private db() {
    if (this.closed) throw new Error('文件存储已经关闭');
    if (!this.database) {
      const open = indexedDB.open('mqtt-chat-files-v1', 1);
      open.onupgradeneeded = () => {
        open.result.createObjectStore('transfers', {keyPath: ['scope','id']}).createIndex('scope','scope');
        open.result.createObjectStore('chunks');
      };
      this.database = requestValue(open);
    }
    return this.database;
  }

  async list(scope: string): Promise<TransferRecord[]> {
    const db = await this.db();
    return requestValue(db.transaction('transfers').objectStore('transfers').index('scope').getAll(scope));
  }
  async save(record: TransferRecord) {
    const tx = (await this.db()).transaction('transfers','readwrite');
    tx.objectStore('transfers').put(record);
    await committed(tx);
  }
  async forget(record: TransferRecord) {
    if (record.backend === 'opfs') {
      try { await this.operation('remove',record.storageKey); }
      catch (e) { if (!(e instanceof Error && /not.*found/i.test(e.message))) throw e; }
    }
    const tx = (await this.db()).transaction(['transfers','chunks'],'readwrite');
    tx.objectStore('transfers').delete([record.scope,record.id]);
    tx.objectStore('chunks').delete(rangeFor(record.storageKey));
    await committed(tx);
  }

  private operation(op: string, key: string, offset = 0, data?: ArrayBuffer) {
    if (this.closed) throw new Error('文件存储已经关闭');
    if (!this.worker) {
      this.worker = new Worker(new URL('./fileStorage.worker.ts', import.meta.url), {type:'module'});
      this.worker.onmessage = ({data}) => {
        const pending = this.callbacks.get(data.request);
        this.callbacks.delete(data.request);
        if (data.error) pending?.reject(new Error(data.error)); else pending?.resolve(data.value);
      };
      this.worker.onerror = () => {
        for (const pending of this.callbacks.values()) pending.reject(new Error('磁盘写入线程不可用'));
        this.callbacks.clear();
        this.worker?.terminate();
        this.worker = undefined;
      };
    }
    const request = ++this.serial;
    return new Promise<number | undefined>((resolve, reject) => {
      this.callbacks.set(request, {resolve,reject});
      this.worker!.postMessage({request,op,key,offset,data}, data ? [data] : []);
    });
  }
  async open(record: TransferRecord) {
    const quota = await navigator.storage?.estimate?.();
    if (quota?.quota !== undefined && quota.usage !== undefined && quota.quota - quota.usage < record.size - record.offset) {
      throw new Error('浏览器存储空间不足，请释放空间后继续接收');
    }
    if (record.backend !== 'idb' && typeof navigator.storage?.getDirectory === 'function') {
      try {
        const offset = await this.operation('open',record.storageKey,record.offset);
        record.backend = 'opfs';
        return offset!;
      } catch (e) {
        if (record.backend === 'opfs' || record.size > FALLBACK_LIMIT) throw e;
      }
    }
    if (record.size > FALLBACK_LIMIT) throw new Error('当前浏览器缺少 OPFS 随机写入支持，单文件接收上限为 32 MiB');
    record.backend = 'idb';
    const tx = (await this.db()).transaction('chunks','readwrite');
    tx.objectStore('chunks').delete(IDBKeyRange.bound([record.storageKey,record.offset],[record.storageKey,Number.MAX_SAFE_INTEGER]));
    await committed(tx);
    return record.offset;
  }
  async write(record: TransferRecord, offset: number, data: ArrayBuffer) {
    if (record.backend === 'opfs') { await this.operation('write',record.storageKey,offset,data); return; }
    const tx = (await this.db()).transaction('chunks','readwrite');
    tx.objectStore('chunks').put(data,[record.storageKey,offset]);
    await committed(tx);
  }
  async flush(record: TransferRecord) {
    if (record.backend === 'opfs') await this.operation('flush',record.storageKey);
  }
  async closeFile(record: TransferRecord) {
    if (record.backend === 'opfs') await this.operation('close',record.storageKey);
  }
  async content(record: TransferRecord): Promise<File> {
    if (record.backend === 'opfs') {
      const root = await (await navigator.storage.getDirectory()).getDirectoryHandle('mqtt-chat-transfers');
      return (await root.getFileHandle(record.storageKey)).getFile();
    }
    const store = (await this.db()).transaction('chunks').objectStore('chunks');
    const parts = await requestValue<ArrayBuffer[]>(store.getAll(rangeFor(record.storageKey)));
    return new File(parts,record.name,{type:record.mime});
  }
  dispose() {
    this.closed = true;
    this.worker?.terminate();
    for (const pending of this.callbacks.values()) pending.reject(new Error('已退出房间'));
    this.callbacks.clear();
    this.database?.then(db => db.close()).catch(() => {});
  }
}
