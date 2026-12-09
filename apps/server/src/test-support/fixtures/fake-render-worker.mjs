// A stand-in render worker for render-pool tests: 'ok' echoes, 'hang' never answers, 'crash' exits the thread,
// 'throw' reports a failure, 'slow:<ms>' answers after a delay. With ODW_TEST_RENDER_WORKER_BOOT_FAIL=1 in the
// environment the worker was started with, it fails at start-up (a stand-in for a module that cannot load).
import { parentPort } from 'node:worker_threads';

if (process.env.ODW_TEST_RENDER_WORKER_BOOT_FAIL === '1') throw new Error('boot failure');

parentPort.on('message', (m) => {
  if (m.svg === 'hang') return;
  if (m.svg === 'crash') process.exit(3);
  if (m.svg === 'throw') return parentPort.postMessage({ id: m.id, error: 'render_failed' });
  const delay = m.svg.startsWith('slow:') ? Number(m.svg.slice(5)) : 0;
  setTimeout(() => parentPort.postMessage({ id: m.id, png: new TextEncoder().encode(`png:${m.svg}`) }), delay);
});
