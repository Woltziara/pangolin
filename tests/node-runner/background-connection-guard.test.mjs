import assert from 'node:assert/strict';
import {makeLoader,Clock,flush,deferred} from './helpers/ets-loader.mjs';
function fixture(){
 const clock=new Clock(),files=new Map(),calls=[];
 const f={clock,files,calls,nets:[{id:1}],vpn:false,ownerAlive:false,netLost:null,owner:{desiredRunning:true,generation:'old',at:clock.now-60000,cleanupPending:false},recover:async()=>{}};
 f.recover=async()=>{f.vpn=true;};
 files.set('connection-control.json',JSON.stringify({kind:'start',state:'confirmed',platformPending:false}));
 const load=makeLoader({
 'services/RuntimeJournal.ets':{RuntimeJournal:{event(){}}},'@kit.AbilityKit':{appManager:{getRunningProcessInformation:async()=>[{pid:10,uid:20,bundleNames:['test']}].concat(f.ownerAlive?[{pid:11,uid:20,bundleNames:['test']}]:[])}},
 '@kit.ArkTS':{process:{pid:10,uid:20}},'vpn/VpnConstants.ets':{BUNDLE_NAME:'test'},
 'services/VpnOwnerBinding.ets':{VpnOwnerBinding:class{ensure(){}async release(){}}},
 '@kit.NetworkKit':{connection:{NetBearType:{BEARER_VPN:4},getAllNets:async()=>f.nets,getNetCapabilities:async()=>({bearerTypes:f.vpn?[4]:[1]}),
 createNetConnection:()=>({on:(_event,fn)=>{f.netLost=fn;},register(){},unregister(){}})}},
 'services/StatusStore.ets':{StatusStore:{readText:(_c,n)=>files.get(n)||'',writeText:(_c,n,v)=>files.set(n,v),readOwnerStatus:()=>({...f.owner})}},
 'services/BackgroundKeepAlive.ets':{BACKGROUND_KEEP_ALIVE:{async ensure(){calls.push('keep');},async stop(){calls.push('stop');}}}},clock.globals());
 f.guard=new (load('services/BackgroundConnectionGuard.ets').BackgroundConnectionGuard)();
 f.guard.setRecoveryHandler(async(c,allowed)=>{calls.push('recover');await f.recover(c,allowed);});return f;
}
{
 const f=fixture();f.guard.arm({});f.guard.setForeground(false);await f.clock.advance(25000);
 assert.equal(f.calls.filter(x=>x==='recover').length,1,'recovers without a foreground callback');
 assert.equal(JSON.parse(f.files.get('background-connection-guard.json')).foreground,false);
}
{
 const f=fixture();f.vpn=true;f.guard.arm({});await f.clock.advance(60000);assert(!f.calls.includes('recover'),'never replaces an existing VPN');
 f.vpn=false;f.guard.disarm({});await f.clock.advance(60000);assert(!f.calls.includes('recover'),'manual stop stays stopped');
}
{
 const f=fixture();f.files.set('background-connection-intent.json','{"enabled":false}');f.guard.attach({});await f.clock.advance(60000);assert(!f.calls.includes('recover'));
}
{
 const f=fixture();const gate=deferred();let allowed;
 f.recover=async(_c,check)=>{allowed=check;await gate.promise;};f.guard.arm({});await f.clock.advance(30000);
 assert(allowed());f.guard.disarm({});assert(!allowed(),'stop fences a recovery already in flight');gate.resolve();await flush();
 assert.notEqual(JSON.parse(f.files.get('background-connection-guard.json')).event,'recover-end');
}
{
 const f=fixture();f.guard.arm({});f.recover=async()=>{throw Error('platform denied');};await f.clock.advance(200000);
 assert.equal(f.calls.filter(x=>x==='recover').length,2,'bounded restart budget');
}
{
 const f=fixture();f.files.set('connection-control.json','{"kind":"stop","state":"pending","platformPending":true}');f.guard.arm({});await f.clock.advance(60000);assert(!f.calls.includes('recover'));
}
{
 const f=fixture();f.owner.desiredRunning=false;f.owner.endReason='system-destroyed';f.guard.arm({});await f.clock.advance(25000);
 assert(f.calls.includes('recover'),'system destruction preserves independently recorded user intent');
}
console.log('PASS independent background recovery, system destruction, other VPN exclusion, persisted stop, cancellation and restart budget');
{
 const f=fixture();f.owner.at=f.clock.now;f.guard.arm({});await f.clock.advance(3100);
 assert(f.calls.includes('recover'),'fresh frozen heartbeat cannot delay OS-proven owner death');
}
{
 const f=fixture();f.ownerAlive=true;f.owner.at=f.clock.now;f.guard.arm({});await f.clock.advance(7000);
 assert(!f.calls.includes('recover'),'a live owner still gets transition debounce');
}
