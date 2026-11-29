import { LINE_HEALTH_HOST } from '../core/LineHealth';
import { outboundIsRunnable, requireCertificateVerification } from '../core/OutboundReady';
import { newSocksSession, SocksSession } from '../core/XrayRuntime';
import { unmappedGroupRuleError, UserRuleRoute } from '../core/UserRuleMap';
import { CanaryResult, socksHttpCanary } from '../net/DataplaneCanary';
import { NodeStore, StoredNode } from './NodeStore';
import { common } from '@kit.AbilityKit';
import { REGION_US, US_AUTO_CANDIDATE_LIMIT } from './NodeCatalog';

const GOOGLE_HOST: string = 'www.google.com';
const PROBE_TIMEOUT_MS: number = 3500;

export class UsProxyCandidate {
  node: StoredNode;
  socks: SocksSession;

  constructor(node: StoredNode, socks: SocksSession) {
    this.node = node;
    this.socks = socks;
  }
}

export function loadUsProxyCandidates(context: common.Context, plan: Record<string, Object>): UsProxyCandidate[] {
  const raw = plan['usCandidates'];
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > US_AUTO_CANDIDATE_LIMIT) {
    throw new Error('美国节点测速结果无效，请重新连接');
  }
  const catalog = NodeStore.loadNodes(context);
  const candidates: UsProxyCandidate[] = [];
  const usedPorts = new Set<number>();
  const ids = new Set<string>();
  (raw as string[]).forEach((id: string) => {
    if (ids.has(id)) return;
    ids.add(id);
    const node = catalog.find((row: StoredNode) => row.id === id && row.region === REGION_US);
    if (node === undefined || !outboundIsRunnable(node.outboundJson) || !matchesUsRules(plan, node)) return;
    for (let attempt = 0; attempt < US_AUTO_CANDIDATE_LIMIT; attempt++) {
      const socks = newSocksSession();
      if (usedPorts.has(socks.port)) continue;
      usedPorts.add(socks.port);
      candidates.push(new UsProxyCandidate(node, socks));
      return;
    }
    throw new Error('无法分配美国线路的本机探测端口');
  });
  if (candidates.length === 0) throw new Error('美国节点已变更，请重新连接');
  return candidates;
}

function matchesUsRules(plan: Record<string, Object>, node: StoredNode): boolean {
  if (plan['v'] === 4) return true;
  const routes = Array.isArray(plan['userRules']) ? plan['userRules'] as UserRuleRoute[] : [];
  const generalGroup = typeof plan['ytGroup'] === 'string' ? plan['ytGroup'] as string : '';
  return unmappedGroupRuleError(routes, generalGroup, node.group).length === 0;
}

export function buildUsProbeConfig(candidates: UsProxyCandidate[]): string {
  const inbounds: Record<string, Object>[] = [];
  const outbounds: Record<string, Object>[] = [{ 'tag': 'block', 'protocol': 'blackhole' }];
  const rules: Record<string, Object>[] = [];
  candidates.forEach((candidate: UsProxyCandidate, index: number) => {
    const tag = `us-check-${index}`;
    const socks = candidate.socks;
    const account: Record<string, string> = { 'user': socks.user, 'pass': socks.pass };
    const settings: Record<string, Object> = { 'auth': 'password', 'accounts': [account], 'udp': false };
    inbounds.push({ 'tag': tag, 'listen': '127.0.0.1', 'port': socks.port, 'protocol': 'socks', 'settings': settings });
    const outbound = JSON.parse(requireCertificateVerification(candidate.node.outboundJson)) as Record<string, Object>;
    outbound['tag'] = tag;
    outbounds.push(outbound);
    rules.push({ 'type': 'field', 'inboundTag': [tag], 'domain': [`full:${GOOGLE_HOST}`, `full:${LINE_HEALTH_HOST}`],
      'port': '80', 'network': 'tcp', 'outboundTag': tag });
  });
  const config: Record<string, Object> = {
    'log': { 'loglevel': 'none' } as Record<string, string>,
    'dns': { 'servers': ['localhost'], 'queryStrategy': 'UseIP' } as Record<string, Object>,
    'inbounds': inbounds,
    'outbounds': outbounds,
    'routing': { 'domainStrategy': 'AsIs', 'rules': rules } as Record<string, Object>
  };
  return JSON.stringify(config);
}

class UsProbeScore {
  candidate: UsProxyCandidate;
  milliseconds: number;

  constructor(candidate: UsProxyCandidate, milliseconds: number) {
    this.candidate = candidate;
    this.milliseconds = milliseconds;
  }
}

export async function verifyUsProxyCandidates(candidates: UsProxyCandidate[]): Promise<UsProxyCandidate[]> {
  const results = await Promise.all(candidates.map(async (candidate: UsProxyCandidate): Promise<UsProbeScore> => {
    const socks = candidate.socks;
    const responses = await Promise.all([GOOGLE_HOST, LINE_HEALTH_HOST].map((host: string) =>
      socksHttpCanary(socks.host, socks.port, host, 80, host, '/generate_204', PROBE_TIMEOUT_MS, socks.user, socks.pass)));
    const verified = responses.every((response: CanaryResult) =>
      response.ok && response.httpCode === 204 && response.marks.statusLineDone >= 0);
    const time = verified ? responses[0].marks.statusLineDone + responses[1].marks.statusLineDone : -1;
    return new UsProbeScore(candidate, time);
  }));
  // The input is already ordered by TCP latency, which breaks equal HTTP scores.
  return results.filter((result: UsProbeScore) => result.milliseconds >= 0)
    .sort((left: UsProbeScore, right: UsProbeScore) => left.milliseconds - right.milliseconds)
    .map((result: UsProbeScore) => result.candidate);
}

export function applyVerifiedUsProxy(context: common.Context, plan: Record<string, Object>, verified: UsProxyCandidate[],
  allowBackup: boolean, backupGroup: string): string {
  const catalog = NodeStore.loadNodes(context);
  const alive = verified.filter((candidate: UsProxyCandidate) => catalog.some((node: StoredNode) =>
    node.id === candidate.node.id && node.region === REGION_US && node.group === candidate.node.group &&
    node.outboundJson === candidate.node.outboundJson));
  if (verified.length === 0) throw new Error('候选美国节点均未通过实际代理检测，请检查订阅或当前网络');
  if (alive.length === 0) throw new Error('通过检测的美国节点已更新，请重新连接');
  const role = plan['v'] === 4 ? 'single' : 'us';
  const winner = alive[0].node;
  writeVerifiedNode(plan, role, winner);
  if (role === 'us') plan['chatgptNodeId'] = winner.id;
  const backup = allowBackup ? alive.slice(1).find((candidate: UsProxyCandidate) =>
    backupGroup.length === 0 || candidate.node.group === backupGroup) : undefined;
  if (backup !== undefined) writeVerifiedNode(plan, `${role}2`, backup.node);
  const payload: Record<string, Object> = {};
  Object.keys(plan).forEach((key: string) => {
    if (key !== 'usCandidates') payload[key] = plan[key];
  });
  return JSON.stringify(payload);
}

function writeVerifiedNode(plan: Record<string, Object>, role: string, node: StoredNode): void {
  plan[role] = JSON.parse(requireCertificateVerification(node.outboundJson)) as Object;
  plan[`${role}Name`] = node.name;
  plan[`${role}Region`] = node.region;
  plan[`${role}${role.endsWith('2') ? 'Id' : 'NodeId'}`] = node.id;
  if (role === 'us') plan['usGroup'] = node.group;
  if (role === 'single') {
    plan['usGroup'] = node.group;
    plan['ytGroup'] = node.group;
  }
}
