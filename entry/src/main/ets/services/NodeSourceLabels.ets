import { common } from '@kit.AbilityKit';
import { SOURCE_IMPORT, SOURCE_MANUAL } from './NodeStore';
import { SubscriptionRecord, SubscriptionStore } from './SubscriptionStore';

export function subscriptionDisplayNames(subscriptions: SubscriptionRecord[]): Record<string, string> {
  const names: Record<string, string> = {};
  const totals = new Map<string, number>();
  const ordinals = new Map<string, number>();
  subscriptions.forEach((subscription: SubscriptionRecord) => {
    totals.set(subscription.name, (totals.get(subscription.name) ?? 0) + 1);
  });
  subscriptions.forEach((subscription: SubscriptionRecord) => {
    const ordinal = (ordinals.get(subscription.name) ?? 0) + 1;
    ordinals.set(subscription.name, ordinal);
    const suffix = (totals.get(subscription.name) ?? 0) > 1 ? `（${ordinal}）` : '';
    names[subscription.id] = `${subscription.name}${suffix}`;
  });
  return names;
}

export function loadNodeSourceLabels(context: common.Context): Record<string, string> {
  const labels: Record<string, string> = {};
  labels[SOURCE_MANUAL] = '手动添加';
  labels[SOURCE_IMPORT] = '链接或文件导入';
  try {
    const names = subscriptionDisplayNames(SubscriptionStore.load(context));
    Object.keys(names).forEach((id: string) => { labels[id] = `订阅 · ${names[id]}`; });
  } catch (_error) {
    // The catalog is still usable when subscription names cannot be loaded.
  }
  return labels;
}

export function nodeSourceLabel(labels: Record<string, string>, sourceId: string): string {
  return labels[sourceId] ?? '订阅来源不可用';
}
