// OPFS synchronous access handles are available only in dedicated workers.
interface AccessHandle {
  write(data: BufferSource, options: { at: number }): number;
  getSize(): number;
  truncate(size: number): void;
  flush(): void;
  close(): void;
}
const handles = new Map<string, AccessHandle>();
async function directory() {
  return (await navigator.storage.getDirectory()).getDirectoryHandle('mqtt-chat-transfers', { create: true });
}
interface Request { request: number; op: 'open' | 'write' | 'flush' | 'close' | 'remove'; key: string; offset: number; data?: ArrayBuffer }
async function run({op, key, offset, data}: Request): Promise<number | void> {
  let handle = handles.get(key);
  if (op === 'open') {
    if (!handle) {
      const file = await (await directory()).getFileHandle(key, {create: true});
      handle = await (file as FileSystemFileHandle & {createSyncAccessHandle(): Promise<AccessHandle>}).createSyncAccessHandle();
      handles.set(key, handle);
    }
    const position = Math.min(offset, handle.getSize());
    handle.truncate(position);
    return position;
  }
  if (op === 'close' || op === 'remove') {
    if (handle) { handle.close(); handles.delete(key); }
    if (op === 'remove') await (await directory()).removeEntry(key);
    return;
  }
  if (!handle) throw new Error('接收文件已经关闭');
  if (op === 'flush') return handle.flush();
  if (!data || handle.write(data, {at: offset}) !== data.byteLength) throw new Error('磁盘写入不完整');
}
let queue = Promise.resolve();
self.onmessage = ({data}: MessageEvent<Request>) => {
  queue = queue.then(async () => {
    try { self.postMessage({request: data.request, value: await run(data)}); }
    catch (e) { self.postMessage({request: data.request, error: e instanceof Error ? e.message : '文件存储不可用'}); }
  });
};
