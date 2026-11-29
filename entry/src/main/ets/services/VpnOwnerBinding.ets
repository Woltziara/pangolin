import { common, bundleManager } from '@kit.AbilityKit';
import { rpc } from '@kit.IPCKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { createVpnAbilityWant } from '../vpn/VpnConstants';
import { StatusStore } from './StatusStore';

// An ordinary, same-app service connection. No system privileges or exported
// component are requested. Only the OS decides whether it raises protection.
export class VpnOwnerBinding {
  private id: number = -1;
  private epoch: number = 0;
  private connected: boolean = false;
  private retryAt: number = 0;
  private errorCode: number = 0;

  ensure(context: common.UIAbilityContext, lost: () => void): void {
    if (this.id >= 0 || Date.now() < this.retryAt) return;
    const epoch = ++this.epoch;
    this.errorCode = 0;
    let id = -1;
    const options: common.ConnectOptions = {
      onConnect: (_element: bundleManager.ElementName, _remote: rpc.IRemoteObject): void => {
        if (epoch !== this.epoch) {
          if (id >= 0) context.disconnectServiceExtensionAbility(id).catch(() => {});
          return;
        }
        this.connected = true; this.errorCode = 0; this.write(context, 'connected');
      },
      onDisconnect: (_element: bundleManager.ElementName): void => {
        if (epoch !== this.epoch) return;
        this.epoch++;
        this.id = -1; this.connected = false; this.write(context, 'disconnected');
        lost();
      },
      onFailed: (code: number): void => {
        if (epoch !== this.epoch) return;
        this.epoch++;
        this.id = -1; this.connected = false; this.errorCode = code;
        this.retryAt = Date.now() + 60000; this.write(context, 'unavailable');
      }
    };
    try {
      id = context.connectServiceExtensionAbility(createVpnAbilityWant(), options);
      if (epoch === this.epoch && this.errorCode === 0) this.id = id;
    } catch (error) {
      this.id = -1; this.errorCode = (error as BusinessError).code || -1;
      this.retryAt = Date.now() + 60000; this.write(context, 'unavailable');
    }
  }

  async release(context: common.UIAbilityContext): Promise<void> {
    const id = this.id;
    this.epoch++; this.id = -1; this.connected = false;
    if (id < 0) return;
    try { await context.disconnectServiceExtensionAbility(id); }
    catch (_error) { /* A dead owner's connection may already be removed by the OS. */ }
    this.write(context, 'released');
  }

  private write(context: common.UIAbilityContext, event: string): void {
    StatusStore.writeText(context, 'vpn-owner-binding.json', JSON.stringify({
      at: Date.now(), connected: this.connected, connectionId: this.id,
      errorCode: this.errorCode, event: event
    }));
  }
}
