// Type-level allow-list (report §11.5): every leaf of ShareViewModel is one of an explicit set of allowed types. A
// string a share carries is a RevealedName, LanguageName or ShareProviderKey (minted only in names.ts) or a literal
// union; anything else (plain or patterned strings, any, unknown, class instances, functions, bigint, symbol, string
// index signatures) is reported by DisallowedLeaves and fails the test.
import { describe, expectTypeOf, it } from 'vitest';
import type { LanguageName, RevealedName, ShareComposerInfo, ShareProviderKey, ShareResponse, ShareViewModel } from './types.js';

type Branded = RevealedName | LanguageName | ShareProviderKey;

/** True for `any` only. */
type IsAny<T> = 0 extends 1 & T ? true : false;

/** True for a string literal or a union of string literals; false for `string` and template-literal patterns. */
type IsLiteralString<T> = [T] extends [string] ? (string extends T ? false : {} extends Record<T & string, 1> ? false : true) : false;

/** A disallowed object: a class instance or built-in that is not a plain record (functions are checked separately). */
type IsInstance<T> = T extends Date | RegExp | Map<unknown, unknown> | Set<unknown> | WeakMap<object, unknown> | WeakSet<object> | Promise<unknown> | Error ? true : false;

/**
 * Every leaf of T that is not allowed. Allowed leaves: the three brands, number, boolean, null, undefined and string
 * literal unions. Checks run non-distributively in order (any, never, unknown, brands, primitives, functions,
 * instances, strings, arrays, objects), so a brand is accepted before any string test can reject it.
 */
type DisallowedLeaves<T> =
  IsAny<T> extends true
    ? T
    : [T] extends [never]
      ? never
      : unknown extends T
        ? T
        : [T] extends [Branded]
          ? never
          : [T] extends [number | boolean | null | undefined]
            ? never
            : T extends Branded | number | boolean | null | undefined
              ? never // a mixed union is checked member by member below
              : T extends bigint | symbol
                ? T
                : T extends (...args: never[]) => unknown
                  ? T
                  : IsInstance<T> extends true
                    ? T
                    : T extends string
                      ? IsLiteralString<T> extends true
                        ? never
                        : T
                      : T extends readonly (infer E)[]
                        ? DisallowedLeaves<E>
                        : T extends object
                          ? string extends keyof T
                            ? T
                            : { [K in keyof T]-?: DisallowedLeaves<T[K]> }[keyof T]
                          : T;

describe('ShareViewModel leaves (positive allow-list)', () => {
  it('has no disallowed leaf', () => {
    expectTypeOf<DisallowedLeaves<ShareViewModel>>().toBeNever();
    expectTypeOf<DisallowedLeaves<ShareResponse['share']>>().toBeNever();
  });

  it('accepts every allowed leaf kind', () => {
    expectTypeOf<
      DisallowedLeaves<{
        a: RevealedName;
        b: LanguageName;
        c: ShareProviderKey;
        d: number;
        e: boolean;
        f: null;
        g: undefined;
        h: 'x' | 'y';
        i: 'only';
        j?: RevealedName | null;
        k: { deep: (0 | 1)[] }[];
        l: readonly LanguageName[];
      }>
    >().toBeNever();
  });

  it('negative controls: each disallowed leaf kind is reported', () => {
    expectTypeOf<DisallowedLeaves<{ a: any }>>().not.toBeNever();
    expectTypeOf<DisallowedLeaves<{ a: unknown }>>().not.toBeNever();
    expectTypeOf<DisallowedLeaves<{ a: bigint }>>().not.toBeNever();
    expectTypeOf<DisallowedLeaves<{ a: Date }>>().not.toBeNever();
    expectTypeOf<DisallowedLeaves<{ a: () => void }>>().not.toBeNever();
    expectTypeOf<DisallowedLeaves<{ a: string }>>().not.toBeNever();
    expectTypeOf<DisallowedLeaves<{ a: Record<string, number> }>>().not.toBeNever();
    expectTypeOf<DisallowedLeaves<{ a: `x${string}` }>>().not.toBeNever();
    expectTypeOf<DisallowedLeaves<{ a: symbol }>>().not.toBeNever();
    expectTypeOf<DisallowedLeaves<{ a: { b: string[] } }>>().toEqualTypeOf<string>();
    expectTypeOf<DisallowedLeaves<{ a: RevealedName | string }>>().not.toBeNever();
    expectTypeOf<DisallowedLeaves<{ a: 'x' | `y${number}` }>>().not.toBeNever();
    // The owner-only composer carries plain strings, so it would fail the check.
    expectTypeOf<DisallowedLeaves<ShareComposerInfo>>().not.toBeNever();
  });

  it('brands do not accept plain strings', () => {
    expectTypeOf<string>().not.toMatchTypeOf<RevealedName>();
    expectTypeOf<string>().not.toMatchTypeOf<LanguageName>();
    expectTypeOf<string>().not.toMatchTypeOf<ShareProviderKey>();
  });
});
