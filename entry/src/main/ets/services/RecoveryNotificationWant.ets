import { common, Want, WantAgent, wantAgent } from '@kit.AbilityKit';
import { util } from '@kit.ArkTS';
import { StatusStore } from './StatusStore';
import { BUNDLE_NAME } from '../vpn/VpnConstants';

const AUTH_FILE: string = 'quick-recovery-auth.json';
const ACTION: string = 'pangolin.check-and-recover';

function savedNonce(context: common.Context): string {
  const value = (JSON.parse(StatusStore.readStrictText(context, AUTH_FILE) || '{}') as Record<string, Object>)['nonce'];
  return typeof value === 'string' && /^[a-f0-9-]{36}$/.test(value) ? value : '';
}

export function isRecoveryNotification(context: common.Context, want: Want): boolean {
  try {
    const nonce = savedNonce(context);
    return nonce.length > 0 && want.action === ACTION && want.parameters?.['quickRecoveryNonce'] === nonce;
  } catch (_error) { return false; }
}

export async function createRecoveryNotificationAgent(context: common.Context): Promise<WantAgent> {
  let nonce = '';
  try {
    nonce = savedNonce(context);
    if (nonce.length === 0) {
      nonce = util.generateRandomUUID();
      StatusStore.writeText(context, AUTH_FILE, JSON.stringify({ nonce: nonce }));
    }
  } catch (_error) { nonce = ''; } // Auxiliary action failure must not prevent the background task.
  const want: Want = { bundleName: BUNDLE_NAME, abilityName: 'EntryAbility' };
  if (nonce.length > 0) { want.action = ACTION; want.parameters = { quickRecoveryNonce: nonce }; }
  return wantAgent.getWantAgent({
    wants: [want],
    operationType: wantAgent.OperationType.START_ABILITY,
    requestCode: 0,
    wantAgentFlags: [wantAgent.WantAgentFlags.UPDATE_PRESENT_FLAG]
  });
}
