import { describe, expect, it } from 'vitest';
import { isReadOnlyGraphqlDocument } from './graphql-document.js';

describe('isReadOnlyGraphqlDocument', () => {
  it.each([
    'query Viewer { viewer { login } }',
    '{ viewer { login } }',
    'query Repos($first: Int = 50, $after: String) { viewer { repositories(first: $first, after: $after) { nodes { id } } } }',
    'query A { a { ...F } } fragment F on Thing { id name }',
    'fragment F on Thing { id } query A { a { ...F } }',
    '# a comment with mutation { x }\nquery A { a(label: "mutation { x }") { id } }',
    'query A { a(text: """block "mutation" \\""" string""") { id } }',
    'query A { a(list: [1, 2.5e3, -3], obj: {k: "v"}) @include(if: true) { ... on T { id } } }',
    '﻿query A { a }',
    'query A { a } query B { b }',
  ])('accepts %j', (doc) => {
    expect(isReadOnlyGraphqlDocument(doc)).toBe(true);
  });

  it.each([
    '',
    '   ',
    '# only a comment',
    'mutation M { deleteRepository(id: 1) { ok } }',
    'subscription S { events { id } }',
    'query A { a } mutation M { m }',
    'fragment F on Thing { id }',
    'type Query { a: Int }',
    'schema { query: Query }',
    'extend type Query { b: Int }',
    'query A { a ',
    'query A { a ) }',
    'query A { a(x: [1) ] }',
    'query A { a } }',
    'query A { a(text: "unterminated) }',
    'query A { a(text: """unterminated) }',
    'query A { a(text: "line\nbreak") }',
    'query A { a } ;',
    'query A { a } query',
  ])('rejects %j', (doc) => {
    expect(isReadOnlyGraphqlDocument(doc)).toBe(false);
  });
});
