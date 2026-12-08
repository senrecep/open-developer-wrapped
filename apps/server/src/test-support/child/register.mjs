// `node --import` entry: installs ts-hooks.mjs. Test-only.
import { register } from 'node:module';

register('./ts-hooks.mjs', import.meta.url);
