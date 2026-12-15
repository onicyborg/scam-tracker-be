// Local development: run the API and the background worker together so uploads get scanned.
// tsc-watch restarts this script after every successful compile.
import { spawn } from 'node:child_process';

const processes = [['api', 'dist/src/main.js'], ['worker', 'dist/src/worker/main.js']].map(([name, entry]) => {
  const child = spawn(process.execPath, ['--env-file-if-exists=.env', entry], { stdio: 'inherit' });
  child.on('exit', (code, signal) => { if (!stopping) console.error(`[dev] ${name} exited (${signal ?? code})`); });
  return child;
});
let stopping = false;
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, () => {
    stopping = true;
    for (const child of processes) child.kill(signal);
  });
}
