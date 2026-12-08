// A stand-in render worker for render-pool tests: 'ok' echoes, 'hang' never answers, 'crash' exits the thread,
// 'throw' reports a failure, 'slow:<ms>' answers after a delay.
import { parentPort } from 'node:worker_threads';

parentPort.on('message', (m) => {
  if (m.svg === 'hang') return;
  if (m.svg === 'crash') process.exit(3);
  if (m.svg === 'throw') return parentPort.postMessage({ id: m.id, error: 'render_failed' });
  const delay = m.svg.startsWith('slow:') ? Number(m.svg.slice(5)) : 0;
  setTimeout(() => parentPort.postMessage({ id: m.id, png: new TextEncoder().encode(`png:${m.svg}`) }), delay);
});
