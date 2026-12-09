// Worker entry of the card render pool (render-pool.ts): rasterises one SVG per message with renderCardPng.
import { parentPort } from 'node:worker_threads';
import { renderCardPng } from './card-png.js';

parentPort?.on('message', (m: { id: number; svg: string; opts: Parameters<typeof renderCardPng>[1] }) => {
  try {
    const png = renderCardPng(m.svg, m.opts);
    parentPort?.postMessage({ id: m.id, png: new Uint8Array(png) });
  } catch {
    // Only the outcome crosses back: the SVG or the error text could carry report content.
    parentPort?.postMessage({ id: m.id, error: 'render_failed' });
  }
});
