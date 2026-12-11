import test from 'node:test';
import assert from 'node:assert/strict';
import { makeLoader, deferred, flush } from './helpers/ets-loader.mjs';
import { vpnFixture } from './helpers/vpn-fixture.mjs';

function node(id, latency, region = '美国', group = '') {
  const port = 400 + latency;
  const outbound = {
    protocol: 'trojan',
    settings: { servers: [{ address: 'shared.invalid', port, password: `fixture-${id}` }] },
    streamSettings: { network: 'tcp', security: 'tls', tlsSettings: { serverName: 'shared.invalid' } }
  };
  return { id, name: 'US1', region, server: 'shared.invalid', port, group, protocol: 'trojan',
    outboundJson: JSON.stringify(outbound), latencyMs: -1, latencyAt: 0, latencyText: '' };
}

function fixture(nodes, overrides = {}) {
  const settings = { channelMode: 'single', routeMode: 'rule', singleAutoUs: false, singleNodeId: '',
    chatgptNodeId: '', generalNodeId: '', failoverGroup: '', ...overrides };
  const written = new Map();
  const latencyUpdates = [];
  let meta = {};
  let nextPort = 15000;
  const load = makeLoader({
    'services/SettingsStore.ets': { SettingsStore: { load: () => settings } },
    'services/ConnectionPolicy.ets': { CONNECTION_POLICY: { mode: () => settings.channelMode, autoFailoverEnabled: () => false } },
    'services/StatusStore.ets': { OUTBOUND_FILE: 'outbound.json', StatusStore: {
      readNodeMeta: () => meta, removeFile() {}, writeNodeMetaStaging(_context, text) { meta = JSON.parse(text); },
      writeText(_context, key, text) { written.set(key, text); }
    } },
    'services/NodeStore.ets': { NodeStore: {
      loadNodes: () => nodes, displayName: n => n.name, updateLatency: (_context, id, latency) => latencyUpdates.push([id, latency])
    } },
    'services/UserRuleStore.ets': { UserRuleStore: { enabledRoutes: () => [] } },
    'services/AppRouteStore.ets': { AppRouteStore: { load: () => ({ enabled: false, rules: [] }) } },
    'core/XrayRuntime.ets': { newSocksSession() { return { host: '127.0.0.1', port: nextPort++, user: 'test', pass: 'fixture' }; } },
    'net/DataplaneCanary.ets': {
      tcpConnectCanary: async (_host, port) => ({ ok: true, elapsedMs: port - 400 }),
      socksHttpCanary: async (_localHost, port, dest) => ({
        ok: port !== 15000,
        httpCode: port === 15000 || (port === 15002 && dest === 'cp.cloudflare.com') ? 200 : 204,
        marks: { statusLineDone: port === 15003 ? 18 : 90 }
      })
    }
  });
  return { load, latencyUpdates, getPlan: () => JSON.parse(written.get('outbound.json')), readMeta: () => meta };
}

test('single-channel TCP ranking and reuse select the exact same-name node ID', async () => {
  const f = fixture([node('old-us1', 70), node('new-us1', 16)]);
  const router = f.load('services/SplitRouter.ets');
  await router.prepareSingleProxy({});
  assert.equal(f.getPlan().singleNodeId, 'new-us1');
  assert.equal(f.readMeta().nodeId, 'new-us1');
  assert.deepEqual(f.latencyUpdates, [['old-us1', 70], ['new-us1', 16]]);
  f.latencyUpdates.length = 0;
  await router.prepareSingleProxy({});
  assert.equal(f.getPlan().singleNodeId, 'new-us1');
  assert.deepEqual(f.latencyUpdates, []);
});

test('US auto mode screens by TCP and chooses fastest verified HTTP response by exact ID', async () => {
  const nodes = [node('same-name-old', 10), node('pass-but-slower', 11), node('partial', 12), node('same-name-new', 13),
    node('fifth', 14), node('sixth', 15), node('outside-shortlist', 16), node('non-us', 1, '日本')];
  // Both credentials share an endpoint even though they are separate catalog entries.
  nodes[3].server = nodes[0].server;
  const sameEndpoint = JSON.parse(nodes[3].outboundJson);
  sameEndpoint.settings.servers[0].port = nodes[0].port;
  nodes[3].outboundJson = JSON.stringify(sameEndpoint);
  const f = fixture(nodes, { singleAutoUs: true });
  await f.load('services/SplitRouter.ets').prepareSingleProxy({});
  const plan = f.getPlan();
  assert.deepEqual(plan.usCandidates, nodes.slice(0, 6).map(n => n.id));
  assert.equal(plan.singleNodeId, 'same-name-old');
  const selection = f.load('services/UsProxySelection.ets');
  const candidates = selection.loadUsProxyCandidates({}, plan);
  const config = JSON.parse(selection.buildUsProbeConfig(candidates));
  assert.equal(config.outbounds[0].protocol, 'blackhole');
  for (const [index, inbound] of config.inbounds.entries()) {
    assert.equal(inbound.listen, '127.0.0.1');
    assert.equal(inbound.settings.auth, 'password');
    assert.equal(config.routing.rules[index].outboundTag, inbound.tag);
    assert.deepEqual(config.routing.rules[index].domain, ['full:www.google.com', 'full:cp.cloudflare.com']);
    assert.equal(config.outbounds[index + 1].settings.servers[0].password, `fixture-${candidates[index].node.id}`);
  }
  const verified = await selection.verifyUsProxyCandidates(candidates);
  assert.equal(verified[0].node.id, 'same-name-new');
  assert.ok(verified.every(c => !['same-name-old', 'partial'].includes(c.node.id)));
  assert.throws(() => selection.applyVerifiedUsProxy({}, plan, [], false, ''), /未通过实际代理检测/);
  const effective = JSON.parse(selection.applyVerifiedUsProxy({}, plan, verified, true, ''));
  assert.equal(effective.singleNodeId, 'same-name-new');
  assert.equal(effective.single2Id, 'pass-but-slower');
  assert.ok(!('usCandidates' in effective));
  assert.equal(effective.single.settings.servers[0].password, 'fixture-same-name-new');
  const catalog = f.load('services/NodeCatalog.ets');
  assert.equal(JSON.parse(catalog.failoverSplitMeta('{}', JSON.stringify(effective))).nodeId, 'same-name-new');
  nodes[3] = { ...nodes[3], outboundJson: '{}' };
  assert.throws(() => selection.applyVerifiedUsProxy({}, plan, [verified[0]], false, ''), /节点已更新/);
});

test('dual-mode US auto verifies its own candidates while preserving the general pin', async () => {
  const f = fixture([node('us-slow', 40), node('us-fast', 20), node('general', 1, '日本')], {
    channelMode: 'dual', generalNodeId: 'general'
  });
  await f.load('services/SplitRouter.ets').prepareSingleProxy({});
  const plan = f.getPlan();
  assert.deepEqual(plan.usCandidates, ['us-fast', 'us-slow']);
  assert.equal(plan.ytNodeId, 'general');
  const selection = f.load('services/UsProxySelection.ets');
  const candidates = selection.loadUsProxyCandidates({}, plan);
  const effective = JSON.parse(selection.applyVerifiedUsProxy({}, plan, [candidates[1]], false, ''));
  assert.equal(effective.usNodeId, 'us-slow');
  assert.equal(effective.chatgptNodeId, 'us-slow');
  assert.equal(effective.ytNodeId, 'general');
});

test('dual automatic selection ranks every region for general traffic but never sends GPT to a non-US node', async () => {
  const f = fixture([node('us', 50), node('japan', 20, '日本'), node('hong-kong', 14, '中国香港'),
    node('germany', 8, '德国')], { channelMode: 'dual', routeMode: 'global' });
  const router = f.load('services/SplitRouter.ets');
  await router.prepareSingleProxy({});
  assert.equal(f.getPlan().ytNodeId, 'germany');
  assert.deepEqual(f.getPlan().usCandidates, ['us']);
  assert.equal(f.latencyUpdates.length, 4);

  const noUs = fixture([node('non-us', 8, '中国香港')], { channelMode: 'dual', routeMode: 'global' });
  await assert.rejects(noUs.load('services/SplitRouter.ets').prepareSingleProxy({}), /只使用美国节点/);
  assert.equal(noUs.latencyUpdates.length, 0);
});


test('VPN startup releases its probe core before committing and starting the winning ID', async () => {
  const f = vpnFixture();
  f.usNodes = [node('old-us1', 10), node('new-us1', 13)];
  f.coreConfigs = [];
  f.payload = JSON.stringify({ ...JSON.parse(f.payload), usCandidates: f.usNodes.map(n => n.id) });
  f.canary = async (_host, port) => ({ ok: port !== 18083, message: 'fixture', httpCode: port === 18083 ? 0 : 204,
    elapsedMs: 10, marks: { statusLineDone: 10 } });
  f.v.onCreate(f.want());
  await flush(150);
  const stops = f.events.findIndex(event => event.stopOwner === 11);
  const commit = f.events.indexOf('us-selection-commit');
  assert.equal(f.coreConfigs.length, 2);
  assert.equal(f.coreConfigs[0].inbounds.length, 2);
  assert.equal(f.coreConfigs[1].singleNodeId, 'new-us1');
  assert.ok(stops > f.events.indexOf('core-start') && stops < commit);
  assert.ok(commit < f.events.lastIndexOf('core-start') && f.events.lastIndexOf('core-start') < f.events.indexOf('vpn-create'));
  assert.equal(JSON.parse(f.payload).singleNodeId, 'new-us1');
});

test('cancelling while probes run leaves no winning commit or VPN launch', async () => {
  const f = vpnFixture();
  f.usNodes = [node('new-us1', 10)];
  f.coreConfigs = [];
  f.payload = JSON.stringify({ ...JSON.parse(f.payload), usCandidates: ['new-us1'] });
  const response = deferred();
  f.canary = () => response.promise;
  f.v.onCreate(f.want());
  await flush(100);
  assert.equal(f.coreConfigs.length, 1);
  f.cancel();
  response.resolve({ ok: true, httpCode: 204, marks: { statusLineDone: 10 } });
  await flush(120);
  assert.equal(f.coreConfigs.length, 1);
  assert.ok(f.events.some(event => event.stopOwner === 11));
  assert.ok(!f.events.includes('us-selection-commit') && !f.events.includes('vpn-create'));
});
