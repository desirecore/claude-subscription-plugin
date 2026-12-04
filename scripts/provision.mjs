import { execFileSync } from 'node:child_process';
import { access, copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { dirname, join } from 'node:path';
import { releaseDirectory, releaseRuntime } from './release-runtime.mjs';

const { parent, directory, dependencyKey } = releaseRuntime();
const ready = async () => (await readFile(join(directory,'ready'), 'utf8').catch(()=>'')) === dependencyKey;
if (!(await ready())) {
  const npm = process.platform === 'win32'
    ? [process.execPath, [join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')]]
    : ['npm', []];
  await mkdir(parent, { recursive:true, mode:0o700 });
  const staged = await mkdtemp(join(parent, '.provision-'));
  try {
    for (const path of ['package.json', 'package-lock.json']) await copyFile(join(releaseDirectory,path), join(staged,path));
    execFileSync(npm[0], [...npm[1], 'ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], {
      cwd:staged, stdio:'inherit', windowsHide:true,
    });
    const cli = process.platform === 'win32' ? 'claude.exe' : 'claude';
    await access(join(staged,'node_modules','@anthropic-ai','claude-agent-sdk-' + process.platform + '-' + process.arch,cli),
      constants.X_OK);
    await writeFile(join(staged,'ready'), dependencyKey, { flag:'wx', mode:0o600 });
    try { await rename(staged, directory); }
    catch (error) { if (!(await ready())) throw error; }
  } finally {
    await rm(staged, { recursive:true, force:true });
  }
}
process.stdout.write('CLAUDE_RUNTIME_READY\n');
