import { common } from '@kit.AbilityKit';
import { BACKGROUND_CONNECTION_GUARD } from './BackgroundConnectionGuard';
import { PROBE_SELF_CHECK } from './ProbeSelfCheck';
import { StatusStore } from './StatusStore';

// UI HTTP probes stay foreground-only. The independent connection guardian
// remains active with a visible continuous task while the VPN is requested.
export class BackgroundProbeHost {
  private foreground: boolean = true;
  private attached: boolean = false;

  start(context: common.UIAbilityContext, source: string): void {
    if (!this.attached) { this.attached = true; BACKGROUND_CONNECTION_GUARD.attach(context); }
    if (source === 'Controller.startTunnel') BACKGROUND_CONNECTION_GUARD.arm(context);
    if (source.indexOf('onBackground') >= 0) {
      this.foreground = false;
      BACKGROUND_CONNECTION_GUARD.setForeground(false);
      PROBE_SELF_CHECK.setForeground(false);
      PROBE_SELF_CHECK.stopLoop();
      return;
    }
    if (source.indexOf('onCreate') >= 0 || source.indexOf('onForeground') >= 0) {
      this.foreground = true;
      BACKGROUND_CONNECTION_GUARD.setForeground(true);
      PROBE_SELF_CHECK.setForeground(true);
    }
    if (!this.foreground) return;
    const status = StatusStore.readStatus(context);
    if (status.desiredRunning !== true && source.indexOf('startTunnel') < 0) return;
    PROBE_SELF_CHECK.startLoop(context);
    if (source.indexOf('onForeground') >= 0) PROBE_SELF_CHECK.tick(context, true).catch(() => {});
  }

  stop(context: common.UIAbilityContext, source: string): void {
    if (source.indexOf('onDestroy') >= 0) {
      this.foreground = false; this.attached = false; BACKGROUND_CONNECTION_GUARD.detach(context);
    } else if (source !== 'Controller.owner-exit' && source !== 'Controller.rebuild') {
      BACKGROUND_CONNECTION_GUARD.disarm(context);
    }
    PROBE_SELF_CHECK.stopLoop();
  }
}

export const BACKGROUND_PROBE_HOST: BackgroundProbeHost = new BackgroundProbeHost();
