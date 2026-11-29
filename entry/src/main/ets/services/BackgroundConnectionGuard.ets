import { appManager, common } from '@kit.AbilityKit';
import { process } from '@kit.ArkTS';
import { connection } from '@kit.NetworkKit';
import { StatusStore } from './StatusStore';
import { BACKGROUND_KEEP_ALIVE } from './BackgroundKeepAlive';
import { deadline } from './AsyncDeadline';
import { VpnOwnerBinding } from './VpnOwnerBinding';
import { BUNDLE_NAME } from '../vpn/VpnConstants';
import { RuntimeJournal } from './RuntimeJournal';

type RecoveryHandler = (context: common.UIAbilityContext, allowed: () => boolean) => Promise<void>;
const INTENT = 'background-connection-intent.json';

// This supervisor lives in the UI process, independently of the VPN owner.
// A real continuous task lets its timer run while another app is visible.
export class BackgroundConnectionGuard {
  private enabled: boolean = false;
  private epoch: number = 0;
  private timer: number = -1;
  private busy: boolean = false;
  private absentSamples: number = 0;
  private notBefore: number = 0;
  private attempts: number = 0;
  private windowAt: number = 0;
  private keepAt: number = 0;
  private foreground: boolean = true;
  private handler: RecoveryHandler | null = null;
  private binding: VpnOwnerBinding = new VpnOwnerBinding();
  private netWatch: connection.NetConnection | null = null;
  private lossAt: number = 0;
  private recoverAt: number = 0;
  private recoveredAt: number = 0;
  private lastReceiptAt: number = 0;
  private lastReceipt: string = '';

  setRecoveryHandler(handler: RecoveryHandler): void { this.handler = handler; }
  setForeground(value: boolean): void { this.foreground = value; }

  attach(context: common.UIAbilityContext): void {
    let armed = false;
    try {
      const raw = StatusStore.readText(context, INTENT);
      if (raw.length > 0) armed = (JSON.parse(raw) as Record<string, Object>)['enabled'] === true;
      else {
        const control = JSON.parse(StatusStore.readText(context, 'connection-control.json') || '{}') as Record<string, Object>;
        armed = StatusStore.readOwnerStatus(context).desiredRunning && control['kind'] === 'start' && control['state'] === 'confirmed';
      }
    } catch (_error) { return; }
    if (armed) this.arm(context);
  }

  arm(context: common.UIAbilityContext): void {
    if (!this.enabled) {
      this.enabled = true; this.epoch++; this.notBefore = Date.now() + 3000;
      this.absentSamples = 0; this.attempts = 0; this.windowAt = Date.now();
      StatusStore.writeText(context, INTENT, JSON.stringify({ enabled: true, at: Date.now() }));
    }
    BACKGROUND_KEEP_ALIVE.ensure(context, 'vpn-connection').catch(() => {});
    this.watchVpn(context);
    if (this.timer < 0) this.timer = setInterval(() => { this.tick(context).catch(() => {}); }, 1000);
  }

  disarm(context: common.UIAbilityContext): void {
    this.enabled = false; this.epoch++; this.absentSamples = 0;
    StatusStore.writeText(context, INTENT, JSON.stringify({ enabled: false, at: Date.now() }));
    this.detach(context);
  }

  detach(context: common.UIAbilityContext): void {
    this.enabled = false; this.epoch++;
    if (this.timer >= 0) clearInterval(this.timer);
    this.timer = -1;
    this.binding.release(context).catch(() => {});
    const watch = this.netWatch; this.netWatch = null;
    if (watch !== null) { try { watch.unregister(() => {}); } catch (_error) {} }
    BACKGROUND_KEEP_ALIVE.stop(context, 'guard-detach').catch(() => {});
  }

  private allowed(context: common.UIAbilityContext, epoch: number): boolean {
    if (!this.enabled || epoch !== this.epoch) return false;
    try {
      return (JSON.parse(StatusStore.readText(context, INTENT)) as Record<string, Object>)['enabled'] === true;
    } catch (_error) { return false; }
  }

  private receipt(context: common.UIAbilityContext, event: string, error: string = ''): void {
    if (event === 'vpn-present' && this.lastReceipt === event && Date.now() - this.lastReceiptAt < 30000) return;
    this.lastReceipt = event; this.lastReceiptAt = Date.now();
    if (event !== 'vpn-present' && event !== 'network-unavailable') {
      RuntimeJournal.event(context, 'lifecycle', {}, {}, {
        'reason': event, 'foreground': this.foreground,
        'recoveryMs': this.recoveredAt >= this.recoverAt && this.recoverAt > 0 ? this.recoveredAt - this.recoverAt : 0
      });
    }
    StatusStore.writeText(context, 'background-connection-guard.json', JSON.stringify({
      at: Date.now(), enabled: this.enabled, foreground: this.foreground, event: event,
      attempts: this.attempts, absentSamples: this.absentSamples, error: error,
      lossDetectedAt: this.lossAt, recoveryStartedAt: this.recoverAt, recoveryFinishedAt: this.recoveredAt,
      recoveryMs: this.recoveredAt >= this.recoverAt && this.recoverAt > 0 ? this.recoveredAt - this.recoverAt : 0
    }));
  }

  private watchVpn(context: common.UIAbilityContext): void {
    if (this.netWatch !== null) return;
    try {
      const watch = connection.createNetConnection({ netCapabilities: { bearerTypes: [connection.NetBearType.BEARER_VPN] } });
      this.netWatch = watch;
      watch.on('netLost', () => { if (this.enabled && this.netWatch === watch) this.tick(context).catch(() => {}); });
      watch.register(() => {});
    } catch (_error) { /* One-second OS checks remain available if subscription is unsupported. */ }
  }

  private async ownerAbsent(): Promise<boolean> {
    try {
      const rows = await deadline(appManager.getRunningProcessInformation(), 1800, '后台进程查询超时');
      if (!rows.some((row: appManager.ProcessInformation) => row.pid === process.pid && row.uid === process.uid &&
        row.bundleNames.indexOf(BUNDLE_NAME) >= 0)) return false;
      return rows.every((row: appManager.ProcessInformation) => row.pid === process.pid);
    } catch (_error) { return false; }
  }

  async tick(context: common.UIAbilityContext): Promise<void> {
    if (!this.enabled || this.busy || Date.now() < this.notBefore || this.handler === null) return;
    this.busy = true;
    const epoch = this.epoch;
    try {
      if (Date.now() - this.keepAt >= 30000) {
        this.keepAt = Date.now();
        const kept = await BACKGROUND_KEEP_ALIVE.ensure(context, 'connection-guard');
        if (!this.allowed(context, epoch)) return;
        if (!kept) this.receipt(context, 'background-task-unavailable');
      }
      const owner = StatusStore.readOwnerStatus(context);
      const control = JSON.parse(StatusStore.readText(context, 'connection-control.json') || '{}') as Record<string, Object>;
      if ((!owner.desiredRunning && owner.endReason !== 'system-destroyed') || owner.nativePoisoned ||
        owner.generation.length === 0 || owner.cleanupPending ||
        control['platformPending'] === true || control['kind'] !== 'start' || control['state'] !== 'confirmed') {
        this.absentSamples = 0; return;
      }
      const nets = await deadline(connection.getAllNets(), 2000, '后台网络状态查询超时');
      if (!this.allowed(context, epoch)) return;
      if (nets.length === 0) { this.absentSamples = 0; this.receipt(context, 'network-unavailable'); return; }
      for (let i = 0; i < nets.length; i++) {
        const caps = await deadline(connection.getNetCapabilities(nets[i]), 1500, '后台 VPN 状态查询超时');
        if (!this.allowed(context, epoch)) return;
        if (caps.bearerTypes.indexOf(connection.NetBearType.BEARER_VPN) >= 0) {
          this.binding.ensure(context, () => { if (this.enabled) this.tick(context).catch(() => {}); });
          this.absentSamples = 0; this.receipt(context, 'vpn-present'); return;
        }
      }
      // Release our reference before disappearance proof creates its positive
      // control. OS-confirmed process absence need not wait for stale files.
      await deadline(this.binding.release(context), 1500, '旧进程关联尚未释放');
      if (!this.allowed(context, epoch)) return;
      const gone = await this.ownerAbsent();
      if (!this.allowed(context, epoch)) return;
      if (!gone && (Date.now() - owner.at < 15000 || ++this.absentSamples < 2)) return;
      this.lossAt = Date.now();
      if (Date.now() - this.windowAt >= 300000) { this.windowAt = Date.now(); this.attempts = 0; }
      if (this.attempts >= 2) { this.receipt(context, 'recovery-budget'); return; }
      if (!this.allowed(context, epoch)) return;
      this.attempts++; this.recoverAt = Date.now(); this.recoveredAt = 0; this.receipt(context, 'recover-begin');
      await this.handler(context, (): boolean => this.allowed(context, epoch));
      if (this.allowed(context, epoch)) {
        this.absentSamples = 0; this.notBefore = Date.now() + 2000; this.recoveredAt = Date.now();
        this.receipt(context, 'recover-end');
      }
    } catch (error) {
      this.notBefore = Date.now() + 30000;
      this.receipt(context, 'recover-error', (error as Error).message || '恢复未完成');
    } finally { this.busy = false; }
  }
}

export const BACKGROUND_CONNECTION_GUARD: BackgroundConnectionGuard = new BackgroundConnectionGuard();
