import { registerHooks } from 'node:module';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { releaseRuntime } from './scripts/release-runtime.mjs';

const { directory, dependencyKey } = releaseRuntime();
if (await readFile(join(directory, 'ready'), 'utf8').catch(()=>'') !== dependencyKey) {
  throw new Error('Claude plugin runtime is missing. Run the bundled provisioning script before enabling it.');
}
const dependencyParent = pathToFileURL(join(directory, 'package.json')).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'zod' || specifier === '@anthropic-ai/claude-agent-sdk') {
      return nextResolve(specifier, { ...context, parentURL:dependencyParent });
    }
    return nextResolve(specifier, context);
  },
});
await import(pathToFileURL(join(directory,'node_modules','tsx','dist','loader.mjs')).href);
await import('./src/index.ts');
