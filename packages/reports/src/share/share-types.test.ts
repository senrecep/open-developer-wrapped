// Type-level allow-list (report §11.5): no string-typed leaf of ShareViewModel is a plain string. Every string a share
// carries is a RevealedName, LanguageName or ShareProviderKey (minted only in names.ts) or a literal union.
import { describe, expectTypeOf, it } from 'vitest';
import type { LanguageName, RevealedName, ShareComposerInfo, ShareProviderKey, ShareResponse, ShareViewModel } from './types.js';

type Branded = RevealedName | LanguageName | ShareProviderKey;

/** Every leaf type of T: brands first (they are strings), then arrays, then objects. */
type Leaves<T> = T extends Branded ? T : T extends readonly (infer E)[] ? Leaves<E> : T extends object ? { [K in keyof T]-?: Leaves<T[K]> }[keyof T] : T;

/** The leaves that are `string` itself, or a string type wider than a literal union and not branded. */
type PlainStringLeaves<T> = Leaves<T> extends infer L ? (L extends Branded ? never : L extends string ? (string extends L ? L : never) : never) : never;

describe('ShareViewModel string leaves', () => {
  it('has no plain string leaf', () => {
    expectTypeOf<PlainStringLeaves<ShareViewModel>>().toBeNever();
    expectTypeOf<PlainStringLeaves<ShareResponse['share']>>().toBeNever();
  });

  it('the check sees plain strings (negative control: the owner-only composer has them)', () => {
    expectTypeOf<PlainStringLeaves<ShareComposerInfo>>().not.toBeNever();
    expectTypeOf<PlainStringLeaves<{ a: { b: string[] } }>>().toEqualTypeOf<string>();
    expectTypeOf<PlainStringLeaves<{ a: RevealedName; b: 'x' | 'y'; c: number }>>().toBeNever();
  });

  it('brands do not accept plain strings', () => {
    expectTypeOf<string>().not.toMatchTypeOf<RevealedName>();
    expectTypeOf<string>().not.toMatchTypeOf<LanguageName>();
    expectTypeOf<string>().not.toMatchTypeOf<ShareProviderKey>();
  });
});
