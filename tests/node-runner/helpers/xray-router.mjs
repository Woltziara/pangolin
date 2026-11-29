// Exercise the matching real Xray core without TUN, devices or public traffic.
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';
import http2 from 'node:http2';

export async function listen(handler, host = '127.0.0.1') {
  const server = net.createServer(handler);
  server.listen(0, host);
  await once(server, 'listening');
  return server;
}

export function checkXrayVersion(binary, version) {
  const actual = execFileSync(binary, ['version'], { encoding: 'utf8', timeout: 5000 });
  if (!actual.startsWith(`Xray ${version} `)) throw Error(`Expected Xray ${version}`);
}

export async function startXray(binary, geoDir, generated, { routerOnly = true } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'pangolin-routing-'));
  const config = structuredClone(generated);
  const reservation = await listen();
  const port = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  config.log = { loglevel: 'info' };
  if (routerOnly) {
    config.inbounds = [];
    config.outbounds = config.outbounds.map(({ tag }) => ({ tag, protocol: 'blackhole' }));
    config.api = { tag: 'test-api', listen: `127.0.0.1:${port}`, services: ['RoutingService'] };
  } else {
    config.inbounds[0].port = port;
  }
  await writeFile(join(dir, 'config.json'), JSON.stringify(config));
  const child = spawn(binary, ['run', '-c', join(dir, 'config.json')], {
    env: { ...process.env, XRAY_LOCATION_ASSET: geoDir }, stdio: ['ignore', 'pipe', 'pipe']
  });
  let log = '', spawnError;
  child.on('error', error => { spawnError = error; });
  child.stdout.on('data', data => { log += data; });
  child.stderr.on('data', data => { log += data; });
  let client;
  async function close() {
    client?.destroy();
    if (child.exitCode === null && !spawnError) {
      child.kill('SIGTERM');
      await once(child, 'exit');
    }
    await rm(dir, { recursive: true, force: true });
  }
  try {
    let ready = false;
    for (let i = 0; i < 150; i++) {
      if (spawnError) throw spawnError;
      if (child.exitCode !== null) throw Error(log);
      try {
        await new Promise((resolve, reject) => {
          const socket = net.connect(port, '127.0.0.1', () => { socket.end(); resolve(); });
          socket.on('error', reject);
        });
        ready = true;
        break;
      } catch { await new Promise(resolve => setTimeout(resolve, 20)); }
    }
    if (!ready) throw Error(`Xray startup timed out: ${log}`);
    if (routerOnly) {
      client = http2.connect(`http://127.0.0.1:${port}`);
      client.on('error', () => {});
    }
    return { port, close, log: () => log, route: context => testRoute(client, context) };
  } catch (error) { await close(); throw error; }
}

// The schema is app/router/command/command.proto in the locked core. Only
// protobuf transport is encoded here; rule matching is performed by Xray.
function varint(n) {
  const bytes = [];
  do { const byte = n & 127; n = Math.floor(n / 128); bytes.push(byte | (n ? 128 : 0)); } while (n);
  return Buffer.from(bytes);
}
function field(n, value) {
  if (typeof value === 'number') return Buffer.concat([varint(n * 8), varint(value)]);
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
  return Buffer.concat([varint(n * 8 + 2), varint(bytes.length), bytes]);
}
function decode(bytes) {
  const fields = []; let offset = 0;
  function readVarint() {
    let n = 0, scale = 1, byte;
    do { byte = bytes[offset++]; n += (byte & 127) * scale; scale *= 128; } while (byte & 128);
    return n;
  }
  while (offset < bytes.length) {
    const tag = readVarint(), type = tag & 7;
    if (type === 0) fields.push([tag >> 3, readVarint()]);
    else if (type === 2) {
      const length = readVarint();
      fields.push([tag >> 3, bytes.subarray(offset, offset + length)]); offset += length;
    } else throw Error(`Unexpected protobuf wire type ${type}`);
  }
  return fields;
}
async function testRoute(client, { domain, ip, inbound = 'tun-in', network = 'tcp', port = 443 }) {
  const fields = [field(1, inbound), field(2, network === 'udp' ? 3 : 2), field(6, port)];
  if (domain) fields.push(field(7, domain));
  if (ip) fields.push(field(4, Buffer.from(ip.split('.').map(Number))));
  const payload = field(1, Buffer.concat(fields)), header = Buffer.alloc(5);
  header.writeUInt32BE(payload.length, 1);
  return await new Promise((resolve, reject) => {
    const request = client.request({ ':method': 'POST',
      ':path': '/xray.app.router.command.RoutingService/TestRoute',
      'content-type': 'application/grpc', te: 'trailers' });
    const chunks = []; let status, message;
    const statusHeaders = headers => {
      if (headers['grpc-status'] !== undefined) status = headers['grpc-status'];
      if (headers['grpc-message'] !== undefined) message = headers['grpc-message'];
    };
    request.on('response', statusHeaders);
    request.on('trailers', statusHeaders);
    request.on('data', data => chunks.push(data));
    request.on('error', reject);
    request.setTimeout(5000, () => request.destroy(Error('TestRoute timeout')));
    request.on('end', () => {
      try {
        // Router no-match is distinct from dispatcher fallback. The actual
        // fallback channel is verified separately through a SOCKS connection.
        if (status !== '0') {
          if (status === '2' && decodeURIComponent(message ?? '') === 'common: not enough information for making a decision') return resolve(null);
          throw Error(`TestRoute ${status}: ${message}`);
        }
        const data = Buffer.concat(chunks);
        const body = decode(data.subarray(5, 5 + data.readUInt32BE(1)));
        resolve(body.find(([key]) => key === 12)?.[1].toString());
      } catch (error) { reject(error); }
    });
    request.end(Buffer.concat([header, payload]));
  });
}

export async function socksHttp(port, address, targetPort, host) {
  return await new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    let stage = 0, buffered = Buffer.alloc(0), response = '';
    socket.setTimeout(4000, () => socket.destroy(Error('SOCKS HTTP timeout')));
    socket.on('connect', () => socket.write(Buffer.from([5, 1, 2])));
    socket.on('data', data => {
      try {
        buffered = Buffer.concat([buffered, data]);
        if (stage === 0 && buffered.length >= 2) {
          if (buffered[1] !== 2) throw Error('SOCKS auth method');
          buffered = buffered.subarray(2); stage = 1;
          socket.write(Buffer.concat([Buffer.from([1, 9]), Buffer.from('synthetic'),
            Buffer.from([9]), Buffer.from('synthetic')]));
        }
        if (stage === 1 && buffered.length >= 2) {
          if (buffered[1] !== 0) throw Error('SOCKS auth rejected');
          buffered = buffered.subarray(2); stage = 2;
          const request = Buffer.from([5, 1, 0, 1, ...address.split('.').map(Number), 0, 0]);
          request.writeUInt16BE(targetPort, 8); socket.write(request);
        }
        if (stage === 2 && buffered.length >= 10) {
          if (buffered[1] !== 0) throw Error('SOCKS connect rejected');
          buffered = buffered.subarray(10); stage = 3;
          socket.write(`GET /image HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
        }
        if (stage === 3) { response += buffered.toString(); buffered = Buffer.alloc(0); }
      } catch (error) { socket.destroy(error); }
    });
    socket.on('error', reject);
    socket.on('end', () => { socket.end(); resolve(response); });
  });
}
