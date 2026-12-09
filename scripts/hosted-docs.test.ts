// The hosted legal drafts (docs/hosted/*.md) stay drafts: each opens with the legal-review banner, uses placeholders
// for the operator's own details, and names no real person, address or host.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const DRAFTS = ['privacy-policy.md', 'subprocessors.md', 'erasure.md'];
const read = (name: string) => readFileSync(new URL(`../docs/hosted/${name}`, import.meta.url), 'utf8');

describe('docs/hosted drafts', () => {
  it.each(DRAFTS)('%s opens with the DRAFT banner', (name) => {
    expect(read(name).startsWith('> **DRAFT - requires legal review before publication.**')).toBe(true);
  });

  it.each(DRAFTS)('%s leaves the operator details as placeholders and holds no email address or IP address', (name) => {
    const text = read(name);
    expect(text).toContain('<placeholder');
    expect(text).not.toMatch(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]{2,}/);
    expect(text).not.toMatch(/\b\d{1,3}(?:\.\d{1,3}){3}\b/);
  });

  it('the privacy policy and the erasure text use the operator contact placeholder', () => {
    expect(read('privacy-policy.md')).toContain('`<operator contact>`');
    expect(read('erasure.md')).toContain('`<operator contact>`');
  });
});
