import { runResident } from './server.js';

runResident().catch(() => {
  process.stderr.write('Claude subscription provider startup failed.\n');
  process.exitCode = 1;
});
