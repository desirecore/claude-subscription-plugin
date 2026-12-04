import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { dirname, join } from 'node:path';
import { query, type Options } from '@anthropic-ai/claude-agent-sdk';
import { effortLevels, type Effort } from '../types/wire.js';
import type { Source } from './sources.js';

const run = promisify(execFile);

export const CLAUDE_CODE_VERSION = '2.1.332';

export function nativeExecutable() {
  // The SDK and its optional platform package are version-locked together.
  const modules = dirname(dirname(fileURLToPath(import.meta.resolve('@anthropic-ai/claude-agent-sdk'))));
  const packageName = 'claude-agent-sdk-' + process.platform + '-' + process.arch;
  return join(modules, packageName, process.platform === 'win32' ? 'claude.exe' : 'claude');
}

export interface AuthStatus {
  available: boolean;
  loggedIn: boolean;
  plan?: string;
  expiresAt?: string;
}

export async function readAuth(_source: Source, env: Record<string,string>): Promise<AuthStatus> {
  let stdout: string;
  try {
    ({ stdout } = await run(nativeExecutable(), ['auth', 'status'], { env, timeout: 5000, windowsHide: true, maxBuffer: 65536 }));
  } catch (error) {
    const failure = error as { code?: number; stdout?: string };
    if (failure.code !== 1 || typeof failure.stdout !== 'string') return { available: false, loggedIn: false };
    stdout = failure.stdout;
  }
  return parseAuthStatus(stdout);
}

export function parseAuthStatus(stdout: string): AuthStatus {
  try {
    const auth = JSON.parse(stdout);
    const login = auth.authMethod === 'claude.ai' || auth.authMethod === 'oauth_token';
    const expiresAt = typeof auth.loginExpiresAt === 'string' && Number.isFinite(Date.parse(auth.loginExpiresAt)) ? auth.loginExpiresAt : undefined;
    return { available: true, loggedIn: auth.loggedIn === true && auth.apiProvider === 'firstParty' && login,
      plan: typeof auth.subscriptionType === 'string' ? auth.subscriptionType.slice(0, 40) : undefined, expiresAt };
  } catch {
    return { available: true, loggedIn: false };
  }
}

export const executionOptions = (): Options => ({
  settingSources: [],
  strictMcpConfig: true,
  tools: [],
  skills: [],
  plugins: [],
  agents: {},
  maxTurns: 1,
  persistSession: false,
  permissionMode: 'default',
  extraArgs: { 'disable-slash-commands': null },
  pathToClaudeCodeExecutable: nativeExecutable(),
  settings: {
    autoCompactEnabled: false,
    autoMemoryEnabled: false,
    disableClaudeAiConnectors: true,
    disableBundledSkills: true,
    disableSkillShellExecution: true,
    disableWorkflows: true,
    enabledPlugins: { 'agents-md@builtin': false, 'cc-plugin-plugin-authoring@builtin': false },
  },
});

export interface ModelRow {
  id: string;
  name: string;
  capabilities?: Array<'chat' | 'tool_use' | 'reasoning'>;
  supportedEfforts?: Effort[];
  adaptiveThinking?: boolean;
}

export async function readModels(_source: Source, env: Record<string,string>): Promise<ModelRow[]> {
  const abortController = new AbortController();
  const timer = setTimeout(() => abortController.abort(), 12000);
  const pending = Promise.withResolvers<void>();
  // The SDK receives initialize but no user input, so discovery cannot start a model turn.
  const runtime = query({
    prompt: (async function* () { await pending.promise; })(),
    options: { ...executionOptions(), env, abortController },
  });
  try {
    const entries = await runtime.supportedModels();
    const rows = new Map<string, ModelRow>();
    for (const model of entries) {
      const id = model.resolvedModel ?? model.value;
      if (!/^claude-[a-z0-9-]+$/.test(id)) continue;
      const adaptive = model.supportsAdaptiveThinking === true;
      const supportedEfforts = model.supportedEffortLevels?.filter((level) => effortLevels.includes(level));
      rows.set(id, {
        id, name: (model.displayName || id).slice(0,80),
        capabilities: ['chat', 'tool_use', ...(adaptive || model.supportsEffort ? ['reasoning' as const] : [])],
        ...(supportedEfforts?.length ? { supportedEfforts } : {}),
        adaptiveThinking: adaptive,
      });
    }
    return [...rows.values()];
  } finally {
    clearTimeout(timer);
    pending.resolve();
    runtime.close();
  }
}
