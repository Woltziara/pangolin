import assert from 'node:assert/strict';
import {vpnFixture} from './helpers/vpn-fixture.mjs';
import {deferred,flush} from './helpers/ets-loader.mjs';

async function fixture(name) {
  const f=vpnFixture();f.v.onCreate(f.want(name));await flush(300);
  f.v.stopSupervisor();f.v.stopCanaryTimer();assert(f.native.xrayRunning && f.native.tunRunning);
  f.v.onNetEvent('available',{netId:100});f.events.length=0;return f;
}
const restarts=f=>f.events.filter(x=>x==='core-start').length;

// A current successful path survives topology notifications without a restart.
{
  const f=await fixture('healthy');
  for(let id=101;id<107;id++){f.v.onNetEvent('available',{netId:id});await f.clock.advance(800);await flush(300);}
  assert.equal(restarts(f),0);assert.equal(f.v.networkRefreshPending,false);
  assert.equal(f.v.status.sessionRevision,1);assert.equal(f.v.automaticRecoveries,0);
  f.bearers.set(500,[4]);const epoch=f.v.status.networkEpoch;
  f.v.onNetEvent('available',{netId:500});f.v.onNetEvent('lost',{netId:500});
  assert.equal(f.v.status.networkEpoch,epoch,'VPN self-notifications cannot change the physical network epoch');
}
// A broken path still rebuilds the original route once after a real handoff.
{
  const f=await fixture('broken');let probes=0;
  f.canary=async()=>({ok:++probes>5,message:'scoped check',elapsedMs:1});
  f.v.onNetEvent('lost',{netId:100});f.v.onNetEvent('available',{netId:101});
  await f.clock.advance(800);await flush(400);
  assert.equal(restarts(f),1);assert.equal(f.v.status.sessionRevision,2);
  assert.equal(f.v.automaticRecoveries,1,'successful recovery does not erase the five-minute restart count');
}
// Replay the observed race: a loss/available arrives while route preparation
// is blocked; that same recovery checks the newest epoch and consumes it.
{
  const f=await fixture('covered');const gate=deferred();
  const routes=f.load('services/AppRouteRuntime.ets').AppRouteRuntime,prepare=routes.prepare;
  routes.prepare=async(...args)=>{await gate.promise;return prepare(...args);};
  let probes=0;f.canary=async()=>({ok:++probes>5,message:'path',elapsedMs:1});
  f.v.onNetEvent('available',{netId:101});await f.clock.advance(800);
  assert(f.v.recoverInFlight);
  f.v.onNetEvent('lost',{netId:101});f.v.onNetEvent('available',{netId:102});
  gate.resolve();await flush(400);await f.clock.advance(4000);await flush(300);
  assert.equal(restarts(f),1);assert.equal(f.v.networkRefreshPending,false);
  assert.equal(f.v.verifiedNetworkEpoch,f.v.status.networkEpoch);
}
// An older in-flight check cannot attest a new network; fresh verification is
// required. A manual stop during it must cancel any ensuing automatic rebuild.
{
  const f=await fixture('late');const old=deferred();f.canary=()=>old.promise;
  const pending=f.v.runCanaryCycle();await flush();const previous=f.v.verifiedNetworkEpoch;
  f.v.onNetEvent('available',{netId:101});old.resolve({ok:true,message:'old',elapsedMs:1});
  await pending;assert.equal(f.v.verifiedNetworkEpoch,previous);
  const current=deferred();f.canary=()=>current.promise;await f.clock.advance(800);
  f.cancel('late');await flush(300);current.resolve({ok:false,message:'cancelled',elapsedMs:1});
  await flush(400);await f.clock.advance(5000);
  assert.equal(restarts(f),0);assert.equal(f.v.desiredRunning,false);
}
console.log('PASS healthy handoffs, VPN event exclusion, broken-path recovery, covered-epoch race, stale checks and manual stop');
