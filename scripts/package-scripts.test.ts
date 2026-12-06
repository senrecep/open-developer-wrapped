// Root package.json scripts run through `sh`: an unquoted glob in a pnpm --filter is expanded by the shell into
// directory names, which pnpm then treats as the command to run (P5-R1-03).
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { scripts: Record<string, string> };

describe('root package scripts', () => {
  it.each(Object.entries(pkg.scripts))('%s quotes every --filter glob', (_name, command) => {
    for (const m of command.matchAll(/--filter[ =](\S+)/g)) {
      const arg = m[1] as string;
      if (/[*?[]/.test(arg)) expect(arg, command).toMatch(/^(["']).*\1$/);
    }
  });

  it('the build script builds every package and app', () => {
    expect(pkg.scripts.build).toMatch(/--filter "\.\/packages\/\*\*"/);
    expect(pkg.scripts.build).toMatch(/--filter "\.\/apps\/\*\*"/);
  });
});
