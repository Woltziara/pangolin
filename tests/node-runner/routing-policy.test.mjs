import test from 'node:test';
import assert from 'node:assert/strict';
import { networkInterfaces } from 'node:os';
import { resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { makeLoader } from './helpers/ets-loader.mjs';
import { vpnFixture } from './helpers/vpn-fixture.mjs';
import { checkXrayVersion, listen, startXray, socksHttp } from './helpers/xray-router.mjs';

const load = makeLoader({ 'native/TunnelNative.ets': {} });
const { buildRuntimeXrayConfig } = load('core/XrayRuntime.ets');
const node = { protocol: 'trojan', settings: { servers: [{ address: '127.0.0.1', port: 9, password: 'synthetic' }] },
  streamSettings: { network: 'tcp', security: 'tls', tlsSettings: { serverName: 'fixture.invalid' } } };
const socks = { host: '127.0.0.1', port: 19991, user: 'synthetic', pass: 'synthetic' };
function config(extra = {}, ports = []) {
  return JSON.parse(buildRuntimeXrayConfig(JSON.stringify({ v: 4, single: node, routeMode: 'rule', ...extra }), socks, '', '', false, ports));
}
const dual = { v: 3, us: node, yt: node, channelMode: 'dual', routingProfile: 'chatgpt-general' };

test('default routing waits for the IP pass and retains the intended general channel', () => {
  for (const [extra, expected] of [[{}, 'proxy'], [dual, 'proxy-yt']]) {
    const c = config(extra);
    assert.equal(c.outbounds[0].tag, expected);
    assert.equal(c.routing.domainStrategy, 'IPIfNonMatch');
    assert.ok(!c.routing.rules.some(r => r.inboundTag?.includes('tun-in') &&
      !r.port && !r.ip && !r.domain && !r.network), 'unconditional rule must not preempt DNS/IP matching');
    assert.equal(c.outbounds.find(o => o.tag === 'direct').settings.domainStrategy, 'ForceIPv4');
    assert.notEqual(c.inbounds[0].sniffing.routeOnly, true, 'foreign SNI still replaces poisoned target IPs');
  }
  assert.equal(config({ ...dual, routeMode: 'global' }).outbounds[0].tag, 'proxy');
  assert.equal(config({ ...dual, routeMode: 'direct' }).outbounds[0].tag, 'proxy');
});

test('diagnostic access parser accepts native fallback as well as explicit routes', () => {
  const { v } = vpnFixture();
  for (const tag of ['proxy', 'proxy-yt']) {
    for (const arrow of ['->', '>>']) {
      const parsed = v.parseAccessLine(`accepted tcp:cdn.invalid:443 [tun-in ${arrow} ${tag}]`);
      assert.equal(parsed.tag, tag);
      assert.equal(parsed.dest, 'cdn.invalid:443');
    }
  }
  assert.equal(v.parseAccessLine('accepted tcp:cdn.invalid:443 [other >> proxy]').tag, '');
});

// Opt-in real-core test: no phone/TUN, no public network targets. Use the
// official executable matching CORE_LOCK and the hash-locked Geo files.
// XRAY_TEST_BINARY=/absolute/path/to/xray node --test tests/node-runner/routing-policy.test.mjs
const binary = process.env.XRAY_TEST_BINARY;
const geoDir = resolve(process.env.XRAY_TEST_GEO_DIR ?? new URL('../../entry/src/main/resources/rawfile/geo/', import.meta.url).pathname);
function isolatedDns(c) {
  // TEST-NET ranges belong to geoip:private in this database; use a public
  // non-CN address as routing data only. Mock proxy sockets stay on loopback.
  c.dns.hosts = { 'unlisted-cdn.invalid': '101.226.4.6', 'foreign-cdn.invalid': '8.8.4.4' };
  c.dns.servers = [{ address: '127.0.0.1', port: 9, skipFallback: true }];
  return c;
}

test('real locked Xray: domains, domestic IP fallback, modes and explicit precedence', { skip: !binary, timeout: 30000 }, async () => {
  checkXrayVersion(binary, load('core/CoreInfo.ets').BUNDLED_XRAY_VERSION);
  const lock = JSON.parse(readFileSync(new URL('../../native/GEO_LOCK.json', import.meta.url)));
  for (const name of ['geoip', 'geosite']) {
    assert.equal(createHash('sha256').update(readFileSync(resolve(geoDir, name + '.dat'))).digest('hex'), lock[name].sha256);
  }
  async function verify(extra, cases, ports = []) {
    const xray = await startXray(binary, geoDir, isolatedDns(config(extra, ports)));
    try { for (const [context, expected] of cases) assert.equal(await xray.route(context), expected, JSON.stringify(context)); }
    finally { await xray.close(); }
  }
  const domains = ['weixin.qq.com', 'short.weixin.qq.com', 'szshort.weixin.qq.com', 'szextshort.weixin.qq.com',
    'szquic.weixin.qq.com', 'dns.weixin.qq.com', 'mmbiz.qpic.cn', 'wx.qpic.cn', 'wx.qlogo.cn',
    'mmbiz.qlogo.cn', 'res.wx.qq.com', 'wximg.qq.com', 'wxapp.tc.qq.com', 'vweixin.tc.qq.com',
    'wximg.gtimg.com', 'wechat.com', 'weixinbridge.com'];
  for (const extra of [{}, dual]) {
    await verify(extra, [
      ...domains.map(domain => [{ domain }, 'direct']),
      [{ domain: 'unlisted-cdn.invalid' }, 'direct'],
      [{ ip: '101.226.4.6' }, 'direct'],
      [{ ip: '101.226.4.6', network: 'udp' }, 'direct'],
      [{ domain: 'mmbiz.qpic.cn', network: 'udp' }, 'direct'],
      [{ domain: 'foreign-cdn.invalid' }, null],
      [{ domain: 'google.com', ip: '101.226.4.6' }, extra === dual ? 'proxy-yt' : 'proxy'],
      [{ domain: 'chatgpt.com' }, 'proxy'],
      [{ domain: 'oaistatic.com' }, 'proxy'],
      [{ domain: 'youtube.com', network: 'udp' }, 'block'],
      [{ ip: '223.5.5.5', port: 53, network: 'udp' }, 'dns-out'],
      [{ inbound: 'dns-internal', ip: '223.5.5.5', port: 53, network: 'udp' }, 'direct'],
      [{ inbound: 'dns-internal', ip: '1.1.1.1', port: 53, network: 'udp' }, 'proxy']
    ]);
  }
  await verify({ routeMode: 'global' }, [[{ domain: 'mmbiz.qpic.cn' }, 'proxy'], [{ domain: 'unlisted-cdn.invalid' }, 'proxy']]);
  await verify({ ...dual, routeMode: 'global' }, [
    [{ domain: 'chatgpt.com' }, 'proxy'], [{ domain: 'oaistatic.com' }, 'proxy'],
    [{ domain: 'www.google.com' }, 'proxy-yt'], [{ domain: 'mmbiz.qpic.cn' }, 'proxy-yt'],
    [{ domain: 'foreign-cdn.invalid' }, 'proxy-yt']
  ]);
  await verify({ routeMode: 'direct' }, [[{ domain: 'foreign-cdn.invalid' }, 'direct']]);
  await verify({ routeMode: 'global', userRules: [{ domain: 'qpic.cn', action: 'direct' }] }, [[{ domain: 'mmbiz.qpic.cn' }, 'direct']]);
  await verify({ userRules: [{ domain: 'qq.com', action: 'proxy' }] }, [[{ domain: 'szshort.weixin.qq.com' }, 'proxy']]);
  const appRouting = { config: { version: 1, enabled: true, rules: [{ id: 'a', bundleName: 'fixture.wechat', nodeId: 'a',
    label: 'fixture', enabled: true, createdAt: 1, updatedAt: 1 }] }, nodes: [{ nodeId: 'a', outbound: node }] };
  await verify({ appRouting, userRules: [{ domain: 'qpic.cn', action: 'direct' }] },
    [[{ inbound: 'app-node-0', domain: 'mmbiz.qpic.cn' }, 'app-node-0']], [{ nodeId: 'a', port: 19992 }]);
});

test('real locked Xray: direct connection uses built-in DNS instead of changing to system DNS', { skip: !binary, timeout: 20000 }, async t => {
  const address = Object.values(networkInterfaces()).flat().find(a => a.family === 'IPv4' && !a.internal)?.address;
  if (!address) return t.skip('No local IPv4 interface for distinct system/internal DNS fixture');
  const target = await listen(socket => socket.on('data', () => socket.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nOK')), address);
  try {
    for (const oldPolicy of [true, false]) {
      const c = isolatedDns(config({ userRules: [{ domain: 'localhost', action: 'direct' }] }));
      c.dns.hosts.localhost = address;
      c.outbounds = c.outbounds.map(o => o.tag === 'direct' ? o : { tag: o.tag, protocol: 'blackhole' });
      if (oldPolicy) c.outbounds.find(o => o.tag === 'direct').settings = {};
      const xray = await startXray(binary, geoDir, c, { routerOnly: false });
      try {
        const response = await socksHttp(xray.port, address, target.address().port, 'localhost');
        assert.equal(response.includes('200 OK'), !oldPolicy, 'same controlled DNS difference must fail before and pass after');
        assert.match(xray.log(), /taking detour \[direct\]/);
      } finally { await xray.close(); }
    }
  } finally { await new Promise(resolve => target.close(resolve)); }
});

// Minimal local SOCKS upstream records the destination actually delivered to
// a proxy. This verifies dispatcher fallback and SNI/Host override, rather
// than inferring them from the generated outbound ordering.
async function upstream(label, seen) {
  return await listen(socket => {
    let stage = 0, buffered = Buffer.alloc(0);
    socket.on('error', () => {});
    socket.on('data', data => {
      buffered = Buffer.concat([buffered, data]);
      if (stage === 0 && buffered.length >= 2 + buffered[1]) {
        buffered = buffered.subarray(2 + buffered[1]); stage = 1; socket.write(Buffer.from([5, 0]));
      }
      if (stage === 1 && buffered.length >= 5) {
        const length = buffered[3] === 3 ? 7 + buffered[4] : 10;
        if (buffered.length < length) return;
        seen.push(buffered[3] === 3 ? buffered.subarray(5, 5 + buffered[4]).toString() : buffered.subarray(4, 8).join('.'));
        buffered = buffered.subarray(length); stage = 2;
        socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
      }
      if (stage === 2 && buffered.length) socket.end(`HTTP/1.1 200 OK\r\nContent-Length: ${label.length}\r\nConnection: close\r\n\r\n${label}`);
    });
  });
}

test('real locked Xray: foreign fallback retains single/dual channel and replaces poisoned IP', { skip: !binary, timeout: 20000 }, async () => {
  const usSeen = [], generalSeen = [];
  const us = await upstream('US', usSeen), general = await upstream('GENERAL', generalSeen);
  try {
    for (const extra of [{}, dual]) {
      const c = isolatedDns(config(extra));
      c.outbounds = c.outbounds.map(o => ['proxy', 'proxy-yt'].includes(o.tag) ? {
        tag: o.tag, protocol: 'socks', settings: { servers: [{ address: '127.0.0.1', port: (o.tag === 'proxy' ? us : general).address().port }] }
      } : o);
      const xray = await startXray(binary, geoDir, c, { routerOnly: false });
      try {
        const response = await socksHttp(xray.port, '8.8.4.4', 80, 'foreign-cdn.invalid');
        assert.ok(response.endsWith(extra === dual ? 'GENERAL' : 'US'));
        assert.equal((extra === dual ? generalSeen : usSeen).at(-1), 'foreign-cdn.invalid');
        const protectedResponse = await socksHttp(xray.port, '101.226.4.6', 80, 'google.com');
        assert.ok(protectedResponse.endsWith(extra === dual ? 'GENERAL' : 'US'));
        assert.equal((extra === dual ? generalSeen : usSeen).at(-1), 'google.com', 'proxy receives the domain, never the poisoned domestic IP');
      } finally { await xray.close(); }
    }
  } finally { await Promise.all([us, general].map(server => new Promise(resolve => server.close(resolve)))); }
});
