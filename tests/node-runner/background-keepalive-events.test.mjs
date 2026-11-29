import assert from 'node:assert/strict';
import {makeLoader,Clock} from './helpers/ets-loader.mjs';
const files=new Map(),callbacks={},clock=new Clock(),notifications=[];let rejectPinned=false;
const load=makeLoader({
 'services/RuntimeJournal.ets':{RuntimeJournal:{event(){}}},
 'services/RecoveryNotificationWant.ets':{createRecoveryNotificationAgent:async()=>({action:'recovery'})},
 '@kit.AbilityKit':{},'@kit.BasicServicesKit':{},
 '@kit.NotificationKit':{notificationManager:{ContentType:{NOTIFICATION_CONTENT_SYSTEM_LIVE_VIEW:5},SlotType:{LIVE_VIEW:5},async publish(r){notifications.push(structuredClone(r));if(rejectPinned&&r.template.data.progressValue<0)throw Error("unsupported style");}}},
 '@kit.BackgroundTasksKit':{backgroundTaskManager:{on:(name,callback)=>{callbacks[name]=callback;},getAllContinuousTasks:async()=>[{continuousTaskId:7,notificationId:8,suspendState:false}]}},
 'vpn/VpnConstants.ets':{BUNDLE_NAME:'test'},
 'services/StatusStore.ets':{StatusStore:{writeText:(_c,n,v)=>files.set(n,v),readText:(_c,n)=>files.get(n)||''}}
},clock.globals());
const keep=new (load('services/BackgroundKeepAlive.ets').BackgroundKeepAlive)();
keep.running=true;keep.continuousTaskId=7;keep.notificationId=8;keep.subscribe({});
callbacks.continuousTaskCancel({id:999,reason:2,detailedReason:12});assert(!files.size,'ignore other tasks');
callbacks.continuousTaskCancel({id:7,reason:2,detailedReason:12});
let saved=JSON.parse(files.get('background-keepalive.json'));
assert.equal(saved.lastCancelReason,2);assert.equal(saved.lastCancelDetailedReason,12);assert.equal(saved.ok,false);
const cancelledAt=saved.lastCancelAt;keep.running=true;await keep.touch({});saved=JSON.parse(files.get('background-keepalive.json'));
assert(saved.ok);assert.equal(saved.lastCancelAt,cancelledAt);assert.equal(saved.lastCancelDetailedReason,12,'renewal cannot erase the reason');
callbacks.continuousTaskCancel({id:7,reason:1});saved=JSON.parse(files.get('background-keepalive.json'));assert.equal(saved.lastCancelDetailedReason,0,'unknown detail remains unknown');
keep.running=true;
files.set('dataplane-status.json',JSON.stringify({generation:'one',at:clock.now,uploadBytes:1024,downloadBytes:1024}));
await keep.touch({});assert.equal(notifications.at(-1).id,8);assert.equal(keep.progress,2);
assert.equal(notifications.at(-1).template.name,'downloadTemplate');
assert.equal(notifications.at(-1).template.data.progressValue,-1,'indeterminate transfer uses the system pinned form, not a fabricated percentage');
await keep.touch({});assert.equal(keep.progress,2,'idle counters do not invent progress');
files.set('dataplane-status.json',JSON.stringify({generation:'two',at:clock.now,uploadBytes:1024,downloadBytes:0}));await keep.touch({});assert.equal(keep.progress,3,'owner changes retain actual cumulative transfers');
assert.equal(notifications.at(-1).template.data.fileName,'已传输 0.0 MB · 点击检查');
rejectPinned=true;await keep.touch({});assert.deepEqual(notifications.slice(-2).map(r=>r.template.data.progressValue),[-1,0]);assert.equal(keep.liveViewOk,true);assert.equal(keep.running,true,'an unsupported pin style cannot cancel the real background task');
console.log('PASS task identity filtering, detailed cancellation evidence, and retention after renewal');
let restores=0;keep.ensure=async()=>{restores++;};keep.continuousTaskId=7;
files.set('background-connection-intent.json','{"enabled":true}');callbacks.continuousTaskCancel({id:7,reason:1,detailedReason:3});await clock.advance(1100);assert.equal(restores,1);
callbacks.continuousTaskCancel({id:7,reason:1,detailedReason:3});files.set('background-connection-intent.json','{"enabled":false}');await clock.advance(1100);assert.equal(restores,1,'manual stop fences notification recreation');
