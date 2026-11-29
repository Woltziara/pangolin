import assert from 'node:assert/strict';
import {makeLoader,flush} from './helpers/ets-loader.mjs';
let desiredRunning=false,starts=0,stops=0,forced=0,attached=0,armed=0,disarmed=0,foreground=true;
const load=makeLoader({
 '@kit.AbilityKit':{},
 'services/BackgroundConnectionGuard.ets':{BACKGROUND_CONNECTION_GUARD:{attach(){attached++;},arm(){armed++;},disarm(){disarmed++;},detach(){},setForeground(v){foreground=v;}}},
 'services/StatusStore.ets':{StatusStore:{readStatus:()=>({desiredRunning})}},
 'services/ProbeSelfCheck.ets':{PROBE_SELF_CHECK:{setForeground(){},startLoop(){starts++;},stopLoop(){stops++;},async tick(_c,force){if(force)forced++;}}}
});
const {BackgroundProbeHost}=load('services/BackgroundProbeHost.ets');
const host=new BackgroundProbeHost(),ctx={};
host.start(ctx,'EntryAbility.onCreate');await flush();
assert.equal(starts,0,'opening a stopped app does not probe');assert.equal(attached,1);
host.start(ctx,'Controller.startTunnel');assert.equal(starts,1);
desiredRunning=true;host.start(ctx,'EntryAbility.onForeground');assert.equal(starts,2);assert.equal(forced,1);
host.start(ctx,'EntryAbility.onBackground');assert.equal(stops,1);
host.start(ctx,'EntryAbility.onNewWant');host.start(ctx,'Controller.startTunnel');
assert.equal(starts,2,'background callbacks cannot restart UI-path requests');
host.start(ctx,'EntryAbility.onForeground');assert.equal(starts,3);assert.equal(forced,2);
assert.equal(attached,1);assert.equal(armed,2,'VPN starts arm background recovery even while hidden');assert(foreground);
host.stop(ctx,'Controller.owner-exit');host.stop(ctx,'Controller.rebuild');assert.equal(disarmed,0,'internal recovery keeps the independent supervisor alive');
host.stop(ctx,'disconnect');assert.equal(stops,4);
assert.equal(disarmed,1);
console.log('PASS foreground HTTP probes and independent background recovery lifecycle');
