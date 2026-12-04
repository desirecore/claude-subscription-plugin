import { readdirSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { zipSync } from 'fflate';
import { sha256 } from './release-runtime.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const [target, destination = 'dist'] = process.argv.slice(2);
const platforms = target === 'desktop' ? ['darwin-arm64', 'win32-x64'] : [target];
if (!platforms.every(platform => /^(darwin|win32)-(arm64|x64)$/.test(platform ?? ''))) {
  throw new Error('Choose desktop, darwin-arm64, darwin-x64, win32-x64, or win32-arm64.');
}
const out = resolve(destination);
const inputs = [
  'README.md', 'LICENSE', 'LICENSE.upstream', 'package.json', 'package-lock.json', 'app.json', 'provider.json', 'runtime.json',
  'launcher.mjs', 'install.md', 'source-selection.schema.json', 'scripts/provision.mjs', 'scripts/release-runtime.mjs',
  ...readdirSync(join(root, 'src'), { recursive:true, withFileTypes:true }).filter(entry => entry.isFile())
    .map(entry => relative(root,join(entry.parentPath,entry.name)).split(sep).join('/')),
];
const files = Object.fromEntries(inputs.map(name => [name, readFileSync(join(root,name))]));
files['target.json'] = Buffer.from(JSON.stringify(target === 'desktop' ? { platforms } : { platform:target }) + '\n');
const definition = JSON.parse(files['app.json']);
for (const ref of [definition.extension.runtime.descriptorRef, definition.extension.contributes[0].definitionRef]) {
  if (sha256(files[ref.path]) !== ref.sha256) throw new Error('Regenerate the application definition after changing ' + ref.path);
}
const manifestFiles = Object.keys(files).sort().map(path => ({
  path, sha256:sha256(files[path]), size:files[path].length,
  role:['LICENSE', 'LICENSE.upstream'].includes(path) ? 'license' : path.endsWith('.md') ? 'documentation' : 'runtime',
}));
if (manifestFiles.some(file=>file.size>32*1024*1024) || manifestFiles.reduce((total,file)=>total+file.size,0)>128*1024*1024) {
  throw new Error('AppAuthoring release budget exceeded.');
}
const manifest = {
  schemaVersion:1, canonicalization:'app-release-c14n-v1', definition,
  delivery:{ type:'native-app', runtimeInstructionsPath:'install.md' }, files:manifestFiles,
  source:{ kind:'worktree', sha256:sha256(JSON.stringify(manifestFiles)) },
  supportedPlatforms:platforms.map(platform => platform.split('-')[0]), requiredCapabilities:[],
};
files['app-release.json'] = Buffer.from(JSON.stringify(manifest,null,2) + '\n');
const archive = zipSync(Object.fromEntries(Object.keys(files).sort().map(name => [
  name, [files[name], { mtime:new Date(2000,0,1), os:0 }],
])), { level:9 });
mkdirSync(out, { recursive:true });
const name = 'claude-subscription-' + definition.version + '-' + target + '.zip';
writeFileSync(join(out,name),archive);
writeFileSync(join(out,name+'.sha256'),sha256(archive)+'  '+name+'\n');
process.stdout.write(name + ' ' + sha256(archive) + '\n');
