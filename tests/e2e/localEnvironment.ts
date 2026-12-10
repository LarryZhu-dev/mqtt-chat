import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { createServer as httpsServer } from 'node:https';
import { createConnection, type AddressInfo } from 'node:net';
import { WebSocketServer } from 'ws';
import { build, preview, type PreviewServer } from 'vite';

export default async function setup() {
  const dir = mkdtempSync(join(tmpdir(),'mqtt-chat-e2e-'));
  const cid = 'mqtt-chat-test-' + crypto.randomUUID();
  const config = join(dir,'mosquitto.conf');
  writeFileSync(config,'listener 1883\nallow_anonymous true\npassword_file /tmp/accounts\npersistence false\n');
  const pass = crypto.randomUUID();
  const docker = (...args:string[]) => execFileSync('docker',args,{encoding:'utf8'}).trim();
  let started = false;
  const https = httpsServer();
  const sockets = new WebSocketServer({server:https, maxPayload:1024*1024});
  let vite: PreviewServer | undefined;
  const cleanup = async () => {
    for (const s of sockets.clients) s.terminate();
    sockets.close(); https.close(); await vite?.close();
    if (started) docker('rm','-f',cid);
    rmSync(dir,{force:true,recursive:true});
  };
  try {
    const git = process.platform === 'win32' ? execFileSync('where.exe',['git'],{encoding:'utf8'}).split(/\r?\n/)[0] : '';
    const gitSSL = resolve(dirname(git),'../usr/bin/openssl.exe');
    const ssl = process.env.OPENSSL_PATH || (git && existsSync(gitSSL) ? gitSSL : 'openssl');
    execFileSync(ssl,['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=localhost','-keyout','key.pem','-out','cert.pem'],{cwd:dir,stdio:'pipe'});
    https.setSecureContext({key:readFileSync(join(dir,'key.pem')),cert:readFileSync(join(dir,'cert.pem'))});
    docker('run','-d','--rm','--name',cid,'-p','127.0.0.1::1883','-v',config+':/mosquitto/config/mosquitto.conf:ro',
      '-e','TEST_PASSWORD='+pass,'--entrypoint','sh','eclipse-mosquitto:2','-c',
      'mosquitto_passwd -b -c /tmp/accounts browser "$TEST_PASSWORD" && chown mosquitto:mosquitto /tmp/accounts && exec mosquitto -c /mosquitto/config/mosquitto.conf');
    started = true;
    const port = Number(docker('port',cid,'1883/tcp').split(':').pop());
    sockets.on('connection', ws => {
      const tcp = createConnection({host:'127.0.0.1',port});
      ws.on('message', data=>tcp.write(data as Buffer));
      tcp.on('data', data=>{ if (ws.readyState === ws.OPEN) ws.send(data); });
      tcp.on('error',()=>ws.terminate()); tcp.on('close',()=>ws.close());
      ws.on('error',()=>tcp.destroy()); ws.on('close',()=>tcp.destroy());
    });
    await new Promise<void>(resolve=>https.listen(0,'127.0.0.1',resolve));
    const outDir=join(dir,'site');
    await build({build:{outDir},logLevel:'error'});
    vite=await preview({build:{outDir},preview:{host:'127.0.0.1',port:0},logLevel:'error'});
    process.env.MQTT_CHAT_TEST_PORT = String((https.address() as AddressInfo).port);
    process.env.MQTT_CHAT_TEST_TCP = String(port);
    process.env.MQTT_CHAT_TEST_PASSWORD = pass;
    process.env.MQTT_CHAT_TEST_URL = 'http://127.0.0.1:'+(vite.httpServer!.address() as AddressInfo).port;
    return cleanup;
  } catch (err) { await cleanup(); throw err; }
}
