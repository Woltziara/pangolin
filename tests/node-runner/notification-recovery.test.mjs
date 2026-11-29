import assert from 'node:assert/strict';
import {makeLoader,Clock,deferred,flush} from './helpers/ets-loader.mjs';
function fixture(){
 const clock=new Clock(),files=new Map([['connection-control.json','initial']]),calls=[];
 const f={clock,files,calls,check:async()=>{},state:{at:clock.now,generation:'g',sessionRevision:1,phase:'FORWARDER_RUNNING',desiredRunning:true,vpnCreated:true,tunFdValid:true,xrayRunning:true,forwarderOk:true,connectionHealth:'reachable'}};
 const load=makeLoader({'@kit.AbilityKit':{},'services/RuntimeJournal.ets':{RuntimeJournal:{event(){}}},
 'services/StatusStore.ets':{StatusStore:{readStrictText:(_c,n)=>files.get(n)||'',writeText:(_c,n,v)=>files.set(n,v),readStatus:()=>f.state}},
 'services/ProbeSelfCheck.ets':{PROBE_SELF_CHECK:{async checkNow(){calls.push('check');await f.check();}}},
 'services/ConnectionController.ets':{CONNECTION_CONTROLLER:{async reconcileStatus(){calls.push('inspect');return {...f.state};},async rebuild(){calls.push('rebuild');f.state.connectionHealth='reachable';},async resumeWithAbsentBearer(){calls.push('resume');f.state.connectionHealth='reachable';},async start(){calls.push('start');f.state.connectionHealth='reachable';}}}},clock.globals());
 f.action=new (load('services/NotificationRecovery.ets').NotificationRecovery)();return f;
}
const healthy=fixture();assert.match(await healthy.action.run({}),/未重建/);assert.deepEqual(healthy.calls,['inspect','check']);
const broken=fixture();broken.state.connectionHealth='check-failed';broken.files.set('system-observation.json','{"bearer":"present"}');await broken.action.run({});assert.deepEqual(broken.calls,['inspect','check','rebuild','check']);
const absent=fixture();absent.state.phase='STOP_UNCONFIRMED';absent.files.set('system-observation.json','{"bearer":"absent"}');await absent.action.run({});assert.deepEqual(absent.calls,['inspect','resume','check']);
const stale=fixture();stale.state.at-=60000;await stale.action.run({});assert.deepEqual(stale.calls,['inspect']);
const stopped=fixture(),gate=deferred();stopped.check=()=>gate.promise;const a=stopped.action.run({}),b=stopped.action.run({});assert.equal(a,b);await flush();stopped.files.set('connection-control.json','manual-stop');stopped.state.connectionHealth='check-failed';gate.resolve();assert.match(await a,/变化/);assert.deepEqual(stopped.calls,['inspect','check']);
console.log('PASS notification healthy no-op, same-route repair, absent bearer, stale evidence, repeat-tap coalescing and manual-stop fence');
