import assert from 'node:assert/strict';
import {makeLoader,Clock} from './helpers/ets-loader.mjs';
const clock=new Clock(),files=new Map();let options,connections=0;const released=[];
const context={connectServiceExtensionAbility(_want,o){connections++;options=o;return connections;},async disconnectServiceExtensionAbility(id){released.push(id);}};
const load=makeLoader({'@kit.AbilityKit':{},'@kit.IPCKit':{},'@kit.BasicServicesKit':{},
 '@ohos.bundle.ElementName':{},'vpn/VpnConstants.ets':{createVpnAbilityWant:()=>({})},
 'services/StatusStore.ets':{StatusStore:{writeText:(_c,n,v)=>files.set(n,v)}}},clock.globals());
const binding=new (load('services/VpnOwnerBinding.ets').VpnOwnerBinding)();let lost=0;
binding.ensure(context,()=>lost++);binding.ensure(context,()=>lost++);assert.equal(connections,1,'one binding only');
options.onConnect({},{});assert(JSON.parse(files.get('vpn-owner-binding.json')).connected);
const old=options;await binding.release(context);old.onDisconnect({});assert.equal(lost,0,'release never triggers recovery');assert.deepEqual(released,[1]);
binding.ensure(context,()=>lost++);options.onFailed(16000002);binding.ensure(context,()=>lost++);assert.equal(connections,2,'denied binding is not retried in a tight loop');
options.onConnect({},{});assert.equal(JSON.parse(files.get('vpn-owner-binding.json')).connected,false,'late success cannot revive a failed binding');
await clock.advance(61000);binding.ensure(context,()=>lost++);assert.equal(connections,3);options.onConnect({},{});options.onDisconnect({});assert.equal(lost,1);
console.log('PASS owner binding lifetime, explicit release, denied capability cooldown and disconnect event');
