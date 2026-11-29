import { ErrorJournal } from '../services/ErrorJournal';
import { AppLog as hilog } from '../services/AppLog';
import { AbilityConstant, UIAbility, Want, common } from '@kit.AbilityKit';
import { window, promptAction } from '@kit.ArkUI';
import { BACKGROUND_PROBE_HOST } from '../services/BackgroundProbeHost';
import { StatusStore } from '../services/StatusStore';
import { LATENCY_PROBE } from '../services/LatencyProbe';
import { SystemExitEvidence } from '../services/SystemExitEvidence';
import { BACKGROUND_CONNECTION_GUARD } from '../services/BackgroundConnectionGuard';
import { CONNECTION_CONTROLLER } from '../services/ConnectionController';
import { RuntimeJournal } from '../services/RuntimeJournal';
import { notificationManager } from '@kit.NotificationKit';
import { isRecoveryNotification } from '../services/RecoveryNotificationWant';
import { NOTIFICATION_RECOVERY } from '../services/NotificationRecovery';

const DOMAIN = 0x3200;

export default class EntryAbility extends UIAbility {
  private foreground: boolean = false;
  private notificationPending: boolean = false;
  private notificationBusy: boolean = false;
  onCreate(want: Want, launchParam: AbilityConstant.LaunchParam): void {
    BACKGROUND_CONNECTION_GUARD.setRecoveryHandler(async (context: common.UIAbilityContext, allowed: () => boolean): Promise<void> => {
      const result = await CONNECTION_CONTROLLER.resumeWithAbsentBearer(context, allowed, true);
      if (!result.vpnCreated || !result.xrayRunning || !result.forwarderOk) throw new Error('原线路尚未恢复');
    });
    ErrorJournal.start(this.context, 'ui');
    // Replace the trial's duplicate notification with the system task entry.
    if (StatusStore.readText(this.context, 'quick-recovery-notification.json').length > 0) {
      notificationManager.cancel(45146).then(() => {
        StatusStore.removeFile(this.context, 'quick-recovery-notification.json');
      }).catch(() => {});
    }
    RuntimeJournal.event(this.context, 'lifecycle', {}, {}, { 'reason': 'ui-created' });
    hilog.info(DOMAIN, 'Entry', 'onCreate');
    StatusStore.seedFromRawfile(this.context);
    SystemExitEvidence.start(this.context);
    BACKGROUND_PROBE_HOST.start(this.context, 'EntryAbility.onCreate');
    this.runRequestedLatencyProbe(want);
    this.runRequestedMaintenance(want);
    this.requestNotificationRecovery(want);
  }

  onNewWant(want: Want, launchParam: AbilityConstant.LaunchParam): void {
    BACKGROUND_PROBE_HOST.start(this.context, 'EntryAbility.onNewWant');
    this.runRequestedLatencyProbe(want);
    this.runRequestedMaintenance(want);
    this.requestNotificationRecovery(want);
  }

  private requestNotificationRecovery(want: Want): void {
    if (!isRecoveryNotification(this.context, want) || this.notificationBusy) return;
    this.notificationPending = true;
    this.runNotificationRecovery();
  }

  private runNotificationRecovery(): void {
    if (!this.foreground || !this.notificationPending || this.notificationBusy) return;
    this.notificationPending = false; this.notificationBusy = true;
    NOTIFICATION_RECOVERY.run(this.context).then((message: string) => {
      promptAction.showToast({ message: message });
    }).catch(() => {}).finally(() => { this.notificationBusy = false; });
  }

  private runRequestedMaintenance(want: Want): void {
    const request = want.parameters?.['maintenanceSelfTest'];
    if (typeof request === 'string' && /^[a-f0-9]{8,64}$/.test(request)) {
      ErrorJournal.record('error', 'maintenance-selftest', 'Synthetic diagnostic record; no application fault triggered', `request=${request}`);
    }
  }

  private runRequestedLatencyProbe(want: Want): void {
    const runId = want.parameters?.['latencyProbe'];
    if (typeof runId === 'string' && LATENCY_PROBE.validRunId(runId)) {
      const forceFresh = want.parameters?.['latencyFresh'] === true;
      LATENCY_PROBE.runHttp(this.context, runId, null, forceFresh).catch(() => {
        hilog.warn(DOMAIN, 'Entry', 'latency diagnostic did not complete');
      });
    }
  }


  onDestroy(): void {
    RuntimeJournal.event(this.context, 'lifecycle', {}, {}, { 'reason': 'ui-destroyed' });
    hilog.info(DOMAIN, 'Entry', 'onDestroy');
    SystemExitEvidence.stop();
    BACKGROUND_PROBE_HOST.stop(this.context, 'EntryAbility.onDestroy');
  }

  onWindowStageCreate(windowStage: window.WindowStage): void {
    windowStage.loadContent('pages/Index', (err) => {
      if (err.code) {
        hilog.error(DOMAIN, 'Entry', 'loadContent %{public}s', JSON.stringify(err));
        return;
      }
      hilog.info(DOMAIN, 'Entry', 'content loaded');
    });
  }

  onWindowStageDestroy(): void {
    hilog.info(DOMAIN, 'Entry', 'window destroyed');
  }

  onForeground(): void {
    this.foreground = true;
    RuntimeJournal.event(this.context, 'lifecycle', {}, {}, { 'reason': 'ui-foreground', 'foreground': true });
    hilog.info(DOMAIN, 'Entry', 'foreground');
    BACKGROUND_PROBE_HOST.start(this.context, 'EntryAbility.onForeground');
    this.runNotificationRecovery();
  }

  onBackground(): void {
    this.foreground = false;
    RuntimeJournal.event(this.context, 'lifecycle', {}, {}, { 'reason': 'ui-background', 'foreground': false });
    // Stop UI-path requests when hidden. VPN-owned checks continue in the
    // extension without a separate data-transfer notification.
    hilog.info(DOMAIN, 'Entry', 'background');
    BACKGROUND_PROBE_HOST.start(this.context, 'EntryAbility.onBackground');
  }
}
