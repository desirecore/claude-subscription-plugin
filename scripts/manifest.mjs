import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(process.argv[2] ?? '.');
const read = name => readFileSync(join(root, name));
const ref = path => ({ path, sha256:createHash('sha256').update(read(path)).digest('hex') });
const { version } = JSON.parse(read('package.json'));
const definition = {
  id:'claude-subscription-provider',
  name:'Claude 订阅',
  productKind:'plugin',
  version,
  entrypoints:[],
  placementPolicy:{ showInMyApps:false, allowNavPin:false, allowAgentBinding:false },
  extension:{
    apiVersion:'1.0.0',
    hosts:['agent-service'],
    runtime:{ kind:'service', protocol:'mcp', descriptorRef:ref('runtime.json') },
    contributes:[{ id:'provider', point:'compute.providers', contractVersion:1, definitionRef:ref('provider.json') }],
  },
};
writeFileSync(join(root,'app.json'),JSON.stringify(definition,null,2)+'\n');
