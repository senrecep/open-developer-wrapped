// Minimal GraphQL lexer: decides whether a document is read-only (queries and fragments only).

type Token = { kind: 'name'; value: string } | { kind: 'punct'; value: string };

const PUNCT = new Set(['!', '$', '&', '(', ')', ':', '=', '@', '[', ']', '{', '|', '}']);

function isNameStart(c: string): boolean {
  return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || c === '_';
}

function isNameChar(c: string): boolean {
  return isNameStart(c) || (c >= '0' && c <= '9');
}

/** Tokens of a GraphQL document without whitespace, commas, comments, strings and numbers; null on a lexing error. */
function tokenize(doc: string): Token[] | null {
  const out: Token[] = [];
  let i = 0;
  while (i < doc.length) {
    const c = doc[i] as string;
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === ',' || c === '﻿') {
      i++;
    } else if (c === '#') {
      while (i < doc.length && doc[i] !== '\n' && doc[i] !== '\r') i++;
    } else if (doc.startsWith('"""', i)) {
      const end = findBlockStringEnd(doc, i + 3);
      if (end < 0) return null;
      i = end + 3;
    } else if (c === '"') {
      i++;
      let closed = false;
      while (i < doc.length) {
        const d = doc[i];
        if (d === '\\') i += 2;
        else if (d === '"') {
          closed = true;
          i++;
          break;
        } else if (d === '\n' || d === '\r') return null;
        else i++;
      }
      if (!closed) return null;
    } else if (doc.startsWith('...', i)) {
      out.push({ kind: 'punct', value: '...' });
      i += 3;
    } else if (PUNCT.has(c)) {
      out.push({ kind: 'punct', value: c });
      i++;
    } else if (isNameStart(c)) {
      let j = i + 1;
      while (j < doc.length && isNameChar(doc[j] as string)) j++;
      out.push({ kind: 'name', value: doc.slice(i, j) });
      i = j;
    } else if (c === '-' || (c >= '0' && c <= '9')) {
      let j = i + 1;
      while (j < doc.length && /[0-9.eE+\-]/.test(doc[j] as string)) j++;
      i = j;
    } else {
      return null;
    }
  }
  return out;
}

function findBlockStringEnd(doc: string, from: number): number {
  let i = from;
  while (i < doc.length) {
    if (doc.startsWith('\\"""', i)) i += 4;
    else if (doc.startsWith('"""', i)) return i;
    else i++;
  }
  return -1;
}

/**
 * True when the document lexes, is balanced, has at least one operation, and every top-level definition is a
 * `query` (named or shorthand `{ ... }`) or a `fragment`. Any `mutation`, `subscription` or type-system definition
 * makes it false.
 */
export function isReadOnlyGraphqlDocument(doc: string): boolean {
  const tokens = tokenize(doc);
  if (tokens === null || tokens.length === 0) return false;
  const CLOSER: Record<string, string> = { '}': '{', ')': '(', ']': '[' };
  const stack: string[] = [];
  let atDefinitionStart = true;
  let operations = 0;
  for (const t of tokens) {
    if (atDefinitionStart && stack.length === 0) {
      if (t.kind === 'punct' && t.value === '{') {
        operations++;
      } else if (t.kind === 'name' && t.value === 'query') {
        operations++;
      } else if (!(t.kind === 'name' && t.value === 'fragment')) {
        return false;
      }
      atDefinitionStart = false;
    }
    if (t.kind === 'punct') {
      if (t.value === '{' || t.value === '(' || t.value === '[') stack.push(t.value);
      else if (t.value in CLOSER) {
        if (stack.pop() !== CLOSER[t.value]) return false;
        if (stack.length === 0 && t.value === '}') atDefinitionStart = true;
      }
    }
  }
  return stack.length === 0 && atDefinitionStart && operations > 0;
}
