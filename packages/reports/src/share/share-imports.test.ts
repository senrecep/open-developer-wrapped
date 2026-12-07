// The web bundle imports @odw/reports/share at run time: its modules must not reach @odw/analytics or the builders.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = (f: string): string => fileURLToPath(new URL(f, import.meta.url));

/** Import and export-from specifiers of a module, with whether each is type-only. */
function specifiers(file: string): { spec: string; typeOnly: boolean }[] {
  const src = readFileSync(here(file), 'utf8');
  const out: { spec: string; typeOnly: boolean }[] = [];
  const re = /^(import|export)\s+(type\s+)?[^;]*?from\s+'([^']+)'/gms;
  for (const m of src.matchAll(re)) out.push({ spec: m[3] ?? '', typeOnly: m[2] !== undefined });
  for (const m of src.matchAll(/import\(\s*'([^']+)'\s*\)/g)) out.push({ spec: m[1] ?? '', typeOnly: false });
  return out;
}

/** A relative specifier as a path under src/share/ ("../x.js" → "../x.js", "./y.js" from ../ → "../y.js"). */
function resolved(file: string, spec: string): string {
  if (!spec.startsWith('.')) return spec;
  const abs = fileURLToPath(new URL(spec, new URL(file, import.meta.url)));
  const base = fileURLToPath(new URL('./', import.meta.url));
  const rel = abs.startsWith(base) ? `./${abs.slice(base.length)}` : `../${abs.slice(fileURLToPath(new URL('../', import.meta.url)).length)}`;
  return rel;
}

/** Allowed value imports of the web-facing modules; type-only imports may also name '@odw/domain' and the Wrapped types. */
const CARD_MODULES = ['./card/index.js', './card/layout.js', './card/svg.js', './card/texts.js', './card/themes.js'];
const VALUE_ALLOWED = new Set(['./types.js', './text.js', './names.js', '../archetype-names.js', ...CARD_MODULES]);
const TYPE_ONLY_ALLOWED = new Set(['@odw/domain', '../wrapped-types.js']);

describe('share modules for the web bundle', () => {
  it.each(['index.ts', 'types.ts', 'text.ts', 'names.ts', '../archetype-names.ts', 'card/index.ts', 'card/layout.ts', 'card/svg.ts', 'card/texts.ts', 'card/themes.ts'])('%s imports only the share leaf modules', (file) => {
    const specs = specifiers(file).map((x) => ({ ...x, spec: resolved(file, x.spec) }));
    // themes.ts is a leaf with no imports; every other module must show at least one to the parser.
    if (file !== 'card/themes.ts') expect(specs.length).toBeGreaterThan(0);
    for (const { spec, typeOnly } of specs) {
      if (TYPE_ONLY_ALLOWED.has(spec)) expect(typeOnly, `${file}: ${spec} must be imported with "import type"`).toBe(true);
      else expect(VALUE_ALLOWED.has(spec), `${file}: ${spec}`).toBe(true);
    }
  });

  it('index.ts does not reach the builder', () => {
    expect(specifiers('index.ts').map((s) => s.spec)).toEqual(['./types.js', './text.js', './card/index.js']);
  });

  it('the parser sees imports (control)', () => {
    expect(specifiers('build.ts').map((s) => s.spec)).toContain('@odw/analytics');
  });
});
