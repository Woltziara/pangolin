import assert from 'node:assert/strict';
import { deferred, flush, makeLoader } from './helpers/ets-loader.mjs';
import { uiMethods } from './helpers/ui-methods.mjs';

const { SettingsStore } = makeLoader({ 'services/StatusStore.ets': {} })('services/SettingsStore.ets');
const disk = { channelMode: 'single', routeMode: 'rule', singleNodeId: 'us1',
  singleAutoUs: false, chatgptNodeId: 'old-gpt', generalNodeId: 'old-general', failoverEnabled: false };
const calls = [];
const applying = deferred();
let matches = false;
const home = uiMethods('Index', 'Index', ['changeRoute', 'selectGptDual'], {
  ROUTE_RULE: 'rule',
  AppliedPolicy: { matches: () => matches },
  SettingsStore: { setNodeChoice: SettingsStore.setNodeChoice, update(_ctx, mutator) { mutator(disk); } }
});
Object.assign(home, { context: {}, activeTab: 1, running: true, pageRevision: 0, refresh() {},
  async applyConnection() { calls.push(structuredClone(disk)); await applying.promise; } });
const nodes = uiMethods('Nodes', 'Nodes', ['tapNode', 'assignRole'], {});
Object.assign(nodes, { context: {}, embedded: true, dualChannel: false,
  onRouteSelection(id, chatgpt, usOnly) {
    return home.changeRoute(settings => SettingsStore.setNodeChoice(settings, id, chatgpt, usOnly));
  } });
nodes.tapNode({ id: 'us1' });
assert.equal(calls.length, 1, 'the selected-but-unapplied row itself starts the switch');
assert.equal(calls[0].singleNodeId, 'us1');
assert.equal(home.activeTab, 0);
assert.equal(home.switchingRoute, true);
nodes.tapNode({ id: 'same-label-different-id' });
assert.equal(disk.singleNodeId, 'us1', 'a concurrent tap cannot change the in-flight route');
applying.resolve();
await flush();
assert.equal(home.switchingRoute, false);
matches = true;
nodes.tapNode({ id: 'us1' });
assert.equal(calls.length, 1, 'tapping the live route needs no reconnect');
matches = false;
disk.routeMode = 'global';
home.selectGptDual();
assert.deepEqual(calls.at(-1), {
  channelMode: 'dual', routeMode: 'rule', singleNodeId: 'us1', singleAutoUs: false,
  chatgptNodeId: '', generalNodeId: '', selectionMode: 'auto', manualNodeId: '', failoverEnabled: false
});
assert.equal(calls.length, 2, 'the preset applies the two automatic roles in a single operation');
