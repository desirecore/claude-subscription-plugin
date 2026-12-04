import { constants } from 'node:fs';
import { access, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { randomUUID } from 'node:crypto';

export interface Source {
  id: string;
  label: string;
  configDir: string;
  defaultDirectory: boolean;
}

const safeName = (value: string) => /^[\p{L}\p{N}][\p{L}\p{N}._-]{0,59}$/u.test(value);
const exists = async (path: string) => access(path, constants.F_OK).then(() => true, () => false);

export function createSources(home = homedir(), settings = join(process.env.DESIRECORE_HOME ?? join(home, '.desirecore'), 'config', 'plugins', 'claude-subscription.json')) {
  const cac = join(home, '.cac');
  const envs = join(cac, 'envs');
  const defaultSource: Source = { id: 'default', label: '本机默认登录', configDir: join(home, '.claude'), defaultDirectory: true };

  async function enumerate(): Promise<Source[]> {
    const folders = await readdir(envs, { withFileTypes: true }).catch(() => []);
    const sources = await Promise.all(folders.filter(folder => folder.isDirectory() && safeName(folder.name)).map(async ({ name }) => {
      const configDir = join(envs, name, '.claude');
      if (!await exists(configDir)) return null;
      const [actual, actualEnvs] = await Promise.all([realpath(configDir), realpath(envs)]).catch(() => ['', '']);
      const within = relative(actualEnvs, actual);
      if (!actual || !within || within === '..' || within.startsWith('..' + sep)) return null;
      return { id: 'cac:' + name, label: 'cac 环境 ' + name, configDir, defaultDirectory: false };
    }));
    return [defaultSource, ...sources.filter((source): source is Source => source !== null).sort((a, b) => a.id.localeCompare(b.id))];
  }

  async function selection() {
    try {
      const data = JSON.parse(await readFile(settings, 'utf8'));
      return typeof data.selected === 'string' ? data.selected : 'auto';
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'auto';
      throw new Error('Claude 订阅来源配置无法读取');
    }
  }

  async function selected() {
    const [all, choice] = await Promise.all([enumerate(), selection()]);
    const current = await readFile(join(cac, 'current'), 'utf8').catch(() => '');
    const active = await exists(join(cac, 'stopped')) ? undefined : all.find(source => source.id === 'cac:' + current.trim());
    const source = choice === 'auto' ? active ?? defaultSource : all.find(item => item.id === choice);
    return { choice, source, all, autoSource: active ?? defaultSource };
  }

  async function select(choice: string) {
    if (choice !== 'auto' && !(await enumerate()).some(source => source.id === choice)) {
      throw new Error('找不到指定的 Claude Code 登录来源');
    }
    await mkdir(dirname(settings), { recursive: true, mode: 0o700 });
    const tmp = settings + '.' + randomUUID();
    try {
      await writeFile(tmp, JSON.stringify({ selected: choice }), { flag: 'wx', mode: 0o600 });
      await rename(tmp, settings);
    } finally {
      await rm(tmp, { force: true });
    }
  }
  return { selected, select };
}

export function claudeEnvironment(source: Source): Record<string, string> {
  const names = ['PATH','HOME','USER','LOGNAME','SHELL','USERPROFILE','USERNAME','SystemRoot','WINDIR','ComSpec','TEMP','TMP','TMPDIR',
    'APPDATA','LOCALAPPDATA','PATHEXT','ProgramFiles','LANG','LC_ALL','HTTP_PROXY','HTTPS_PROXY','NO_PROXY','http_proxy','https_proxy','no_proxy','NODE_EXTRA_CA_CERTS'];
  const env = Object.fromEntries(names.flatMap(name => process.env[name] === undefined ? [] : [[name, process.env[name]!]]));
  if (!source.defaultDirectory) env.CLAUDE_CONFIG_DIR = source.configDir;
  env.CLAUDE_CODE_SKIP_AUTO_UPDATE = '1';
  env.DISABLE_AUTOUPDATER = '1';
  return env;
}


export function loginCommand(source: Source, executable: string, platform = process.platform): string {
  if (platform === 'win32') {
    const quote = (value: string) => "'" + value.replaceAll("'", "''") + "'";
    const set = source.defaultDirectory
      ? 'Remove-Item Env:CLAUDE_CONFIG_DIR -ErrorAction Ignore'
      : '$env:CLAUDE_CONFIG_DIR=' + quote(source.configDir);
    return '& { $old=$env:CLAUDE_CONFIG_DIR; try { ' + set + '; & ' + quote(executable)
      + ' auth login } finally { $env:CLAUDE_CONFIG_DIR=$old } }';
  }
  const quote = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'";
  const set = source.defaultDirectory ? '-u CLAUDE_CONFIG_DIR' : 'CLAUDE_CONFIG_DIR=' + quote(source.configDir);
  return 'env ' + set + ' ' + quote(executable) + ' auth login';
}
