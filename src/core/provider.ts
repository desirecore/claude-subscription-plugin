import { claudeEnvironment, createSources, loginCommand, type Source } from './sources.js';
import { nativeExecutable, readAuth, readModels, type AuthStatus, type ModelRow } from './cli.js';

export interface ProviderDependencies {
  sources?: ReturnType<typeof createSources>;
  environment?: (source: Source) => Record<string,string>;
  auth?: (source: Source, env: Record<string,string>) => Promise<AuthStatus>;
  models?: (source: Source, env: Record<string,string>) => Promise<ModelRow[]>;
}

const refresh = { id:'refresh', kind:'refresh', label:'重新检测' };
const choose = { id:'select-source', kind:'select', label:'选择 Claude Code 登录来源' };

export function createProvider(connection: { baseUrl: string; auth: { type:'bearer'; token:string } }, overrides: ProviderDependencies) {
  const sources = overrides.sources ?? createSources();
  const environment = overrides.environment ?? claudeEnvironment;
  const auth = overrides.auth ?? readAuth;
  const probeModels = overrides.models ?? readModels;
  // Only one source's model list is retained. The key includes the login
  // status metadata so changing source or its login invalidates the inventory.
  let catalog: { key:string; validUntil:number; models:ModelRow[] } | undefined;

  async function inspect(source: Source) {
    const env = environment(source);
    const status = await auth(source, env);
    return { source, env, status };
  }

  async function inventory(selected: Awaited<ReturnType<typeof inspect>>) {
    const { source, env, status } = selected;
    if (!status.loggedIn) {
      catalog = undefined;
      return [];
    }
    const key = JSON.stringify([source.configDir, status.plan, status.expiresAt]);
    if (catalog?.key === key && catalog.validUntil > Date.now()) return catalog.models;
    const rows = await probeModels(source, env);
    catalog = { key, models:rows, validUntil:Date.now() + (rows.length ? 60_000 : 3_000) };
    return rows;
  }

  async function current() {
    const resolved = await sources.selected();
    return { ...resolved, active:resolved.source ? await inspect(resolved.source) : undefined };
  }

  async function document() {
    const { choice, all, active, autoSource } = await current();
    const shown = [...all];
    if (shown.length > 30) {
      const pinned = new Set([active?.source.id, autoSource.id, 'default']);
      shown.sort((a, b) => Number(pinned.has(b.id)) - Number(pinned.has(a.id)));
      shown.length = 30;
    }
    const others = await Promise.all(shown.map(async source => {
      const status = source.id === active?.source.id ? active.status : (await inspect(source)).status;
      // The source selector must also let users reach the login hint.
      return { id:source.id, label:source.label, available:status.available };
    }));
    const sourceOptions = [{ id:'auto', label:'自动跟随 cac', available:!!others.find(source => source.id === autoSource.id)?.available }, ...others];
    if (!sourceOptions.some(source => source.id === choice)) {
      sourceOptions.push({ id:choice, label:'原选中的来源', available:false });
    }
    const base = { contractVersion:'1.0.0', sources:{ selected:choice, options:sourceOptions }, actions:[refresh, choose] };
    if (!active) return { ...base, state:'needs-login', summary:'原选中的 Claude Code 来源不可用' };
    if (!active.status.available) return { ...base, state:'unavailable', summary:'无法启动 Claude Code 登录检测' };
    if (!active.status.loggedIn) {
      return { ...base, state:'needs-login', summary:'需要登录 Claude Code', detail:active.source.label,
        actions:[...base.actions, { id:'login-cli', kind:'command-hint', label:'在选中的环境中登录', command:loginCommand(active.source, nativeExecutable()) }] };
    }
    const models = await inventory(active);
    const expiry = active.status.expiresAt && Date.parse(active.status.expiresAt);
    return {
      ...base,
      state:expiry && expiry - Date.now() < 24*60*60*1000 ? 'expiring' : 'ready',
      summary:active.status.plan ? '已登录 · ' + active.status.plan : '已登录 Claude Code',
      detail:expiry ? active.source.label + ' · 登录预计到期 ' + active.status.expiresAt : active.source.label,
      ...(active.status.plan ? { account:{ plan:active.status.plan } } : {}),
      connection, models:models.map(({ adaptiveThinking: _adaptiveThinking, ...row }) => row),
    };
  }

  async function action(args: { id?:string; value?:string }) {
    if (args.id === 'select-source' && typeof args.value === 'string') await sources.select(args.value);
    else if (args.id !== 'refresh') throw new Error('不支持的 Claude 订阅操作');
    catalog = undefined;
    return document();
  }

  return { current, inventory, document, action };
}
