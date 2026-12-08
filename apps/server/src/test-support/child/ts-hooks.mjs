// Module hooks for running the TypeScript sources in a child process with Node's own type stripping: a relative
// `./x.js` import resolves to `./x.ts` when only the TypeScript source exists. Test-only.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export async function resolve(specifier, context, next) {
  if ((specifier.startsWith('./') || specifier.startsWith('../')) && specifier.endsWith('.js') && context.parentURL?.startsWith('file:')) {
    const ts = new URL(specifier.slice(0, -3) + '.ts', context.parentURL);
    if (existsSync(fileURLToPath(ts)) && !existsSync(fileURLToPath(new URL(specifier, context.parentURL)))) return next(ts.href, context);
  }
  return next(specifier, context);
}
