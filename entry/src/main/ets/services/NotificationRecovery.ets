import { common } from '@kit.AbilityKit';
import { StatusStore } from './StatusStore';
import { CONNECTION_CONTROLLER } from './ConnectionController';
import { PROBE_SELF_CHECK } from './ProbeSelfCheck';
import { isConnectionEstablished } from '../net/ConnectionHealth';
import { CONTROL_FILE } from '../net/OwnerTerminal';
import { ErrorJournal } from './ErrorJournal';
import { RuntimeJournal } from './RuntimeJournal';

export class NotificationRecovery {
  private flight: Promise<string> | null = null;

  run(context: common.UIAbilityContext): Promise<string> {
    if (this.flight !== null) return this.flight;
    const work = this.perform(context);
    this.flight = work;
    work.finally(() => { if (this.flight === work) this.flight = null; }).catch(() => {});
    return work;
  }

  private async perform(context: common.UIAbilityContext): Promise<string> {
    let result = '检查未完成，原线路保持';
    try {
      const control = StatusStore.readStrictText(context, CONTROL_FILE);
      const observed = await CONNECTION_CONTROLLER.reconcileStatus(context, true);
      if (StatusStore.readStrictText(context, CONTROL_FILE) !== control) { result = '连接状态已变化，本次操作结束'; return result; }
      if (isConnectionEstablished(observed, Date.now())) {
        await PROBE_SELF_CHECK.checkNow(context);
        const checked = StatusStore.readStatus(context);
        if (StatusStore.readStrictText(context, CONTROL_FILE) !== control ||
          checked.generation !== observed.generation || checked.sessionRevision !== observed.sessionRevision) {
          result = '连接状态已变化，本次操作结束'; return result;
        }
        if (checked.connectionHealth === 'reachable') { result = '当前网络正常，未重建连接'; return result; }
        if (checked.connectionHealth !== 'check-failed' && checked.connectionHealth !== 'offline') return result;
      } else if (['STOPPED', 'IDLE', 'ERROR', 'POISONED', 'STOP_UNCONFIRMED'].indexOf(observed.phase) < 0) {
        const system = JSON.parse(StatusStore.readStrictText(context, 'system-observation.json') || '{}') as Record<string, Object>;
        const fresh = observed.at > 0 && Date.now() >= observed.at && Date.now() - observed.at <= 25000;
        if (system['bearer'] !== 'absent' && (!fresh ||
          ['STARTING', 'VPN_CREATED', 'CORE_RUNNING', 'RECONNECTING'].indexOf(observed.phase) >= 0)) return result;
      }
      if (StatusStore.readStrictText(context, CONTROL_FILE) !== control) { result = '连接操作已取消'; return result; }
      if (observed.phase === 'STOPPED' || observed.phase === 'IDLE') await CONNECTION_CONTROLLER.start(context);
      else {
        const system = JSON.parse(StatusStore.readStrictText(context, 'system-observation.json') || '{}') as Record<string, Object>;
        if (system['bearer'] === 'absent') await CONNECTION_CONTROLLER.resumeWithAbsentBearer(context);
        else if (system['bearer'] === 'present') await CONNECTION_CONTROLLER.rebuild(context);
        else throw new Error('系统 VPN 状态尚未确认');
      }
      await PROBE_SELF_CHECK.checkNow(context);
      result = StatusStore.readStatus(context).connectionHealth === 'reachable' ?
        '原线路已恢复，当前网络正常' : '恢复后检测未通过，请查看首页';
      return result;
    } catch (error) {
      ErrorJournal.error('notification-recovery', error);
      result = '检查或恢复未完成，请查看首页'; return result;
    } finally {
      StatusStore.writeText(context, 'notification-recovery-result.json', JSON.stringify({ at: Date.now(), result: result }));
      RuntimeJournal.event(context, 'lifecycle', {}, {}, { 'reason': 'notification-check' });
    }
  }
}

export const NOTIFICATION_RECOVERY: NotificationRecovery = new NotificationRecovery();
