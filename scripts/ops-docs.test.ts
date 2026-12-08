// Operator instructions that must stay correct (OPS-1, OPS-3, OPS-5, OPS-6, OPS-7, OPS-8, MC-2, MC-3). Each check pins
// the one fact that a wrong copy-paste would break, not the prose around it.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

/** The body of the markdown section that starts with `heading`, up to the next heading of the same or higher level. */
function section(markdown: string, heading: string): string {
  const start = markdown.indexOf(`${heading}\n`);
  if (start < 0) throw new Error(`missing section ${heading}`);
  const level = /^#+/.exec(heading)?.[0].length ?? 2;
  const rest = markdown.slice(start + heading.length + 1);
  const next = rest.search(new RegExp(`^#{1,${level}} `, 'm'));
  return next < 0 ? rest : rest.slice(0, next);
}

/** Shell commands inside ``` fences, with `\` line continuations joined. */
function commands(markdown: string): string[] {
  return [...markdown.matchAll(/```sh\n([\s\S]*?)```/g)].flatMap((m) => (m[1] ?? '').replace(/\s*\\\n\s*/g, ' ').split('\n').map((l) => l.trim()).filter((l) => l !== '' && !l.startsWith('#')));
}

describe('docs/backup-restore.md', () => {
  const doc = read('docs/backup-restore.md');
  const restoring = section(doc, '## Restoring');

  it('stops the Litestream sidecar together with odw before a restore and starts on a fresh replica (OPS-1)', () => {
    expect(commands(restoring).some((c) => /-f docker\/compose\.litestream\.yaml .*\bstop odw litestream$/.test(c))).toBe(true);
    expect(restoring).toMatch(/fresh replica/);
    expect(restoring).toContain('LITESTREAM_REPLICA_URL');
  });

  it('copies a backup onto a new host as uid 1000 with mode 0600, never with `docker compose cp` (OPS-3)', () => {
    const newHost = section(doc, '### Restoring on a new host');
    const cmds = commands(newHost);
    const copy = cmds.find((c) => c.includes('/backups/odw-'));
    expect(copy).toBeDefined();
    // Streamed through the service as its own user (uid 1000), with a umask that makes the file 0600.
    expect(copy).toMatch(/^docker compose run --rm -T --no-deps --entrypoint sh odw -c 'umask 077 && cat > \/backups\/odw-[\d-]+\.db' < \.\/odw-[\d-]+\.db$/);
    expect(copy).not.toMatch(/-u 0|--user|--cap-add/);
    for (const c of cmds) expect(c, c).not.toContain('docker compose cp');
  });

  it('says a file:// replica volume must be given to uid 1000 (OPS-6)', () => {
    expect(section(doc, '## Litestream (opt-in)')).toMatch(/chown 1000:1000 \/replica/);
  });
});

describe('docker/litestream.yml', () => {
  const yml = read('docker/litestream.yml');
  const db = yml.slice(yml.indexOf('\ndbs:\n'));
  /** `key: value` lines of the one database entry, comments dropped. */
  const dbKeys = Object.fromEntries(
    [...db.matchAll(/^ {4}([a-z-]+):[ \t]*(\S*)[ \t]*$/gm)].map((m) => [m[1] ?? '', m[2] ?? '']),
  );

  it('sets the documented Litestream 0.5 checkpoint options explicitly, on the database entry', () => {
    expect(dbKeys).toMatchObject({ 'checkpoint-interval': '1m', 'min-checkpoint-page-count': '1000', 'truncate-page-n': '121359' });
  });

  it('uses no checkpoint option that Litestream 0.5 removed or never had', () => {
    // max-checkpoint-page-count was removed in 0.5.0 (RESTART checkpoints); a typo would be ignored silently.
    const known = ['path', 'checkpoint-interval', 'min-checkpoint-page-count', 'truncate-page-n', 'replica'];
    expect(Object.keys(dbKeys).filter((k) => !known.includes(k))).toEqual([]);
    expect(yml).not.toMatch(/^\s*max-checkpoint-page-count:/m);
  });
});

describe('docs/privacy.md', () => {
  it('does not promise the within-a-day erase under the Litestream overlay, and says how to finish it', () => {
    const doc = read('docs/privacy.md');
    const i = doc.indexOf('**With the Litestream overlay**');
    expect(i).toBeGreaterThan(0);
    const para = doc.slice(i, doc.indexOf('\n\n', i));
    expect(para).toMatch(/"within a day" note does not hold/);
    expect(para).toMatch(/stop the\s+`litestream` service, restart `odw`/);
  });
});

describe('docker/compose.split-backup.yaml', () => {
  it('is documented with the order split, backup, split-backup (backups run in the worker)', () => {
    const cmds = commands(section(read('docs/docker.md'), '### Separate web and worker processes: `docker/compose.split.yaml`'));
    expect(cmds.some((c) => /-f docker\/compose\.split\.yaml -f docker\/compose\.backup\.yaml -f docker\/compose\.split-backup\.yaml\b/.test(c))).toBe(true);
  });
});

describe('docker/compose.litestream.yaml', () => {
  it('says a file:// replica volume must be given to uid 1000 (OPS-6)', () => {
    expect(read('docker/compose.litestream.yaml')).toMatch(/#\s+docker run --rm -v \S+:\/replica \S+ chown 1000:1000 \/replica/);
  });
});

describe('docs/self-hosting.md', () => {
  const doc = read('docs/self-hosting.md');
  const upgrade = section(doc, '## Upgrade');

  it('backs up before an upgrade without the backup overlay and restores the same file on rollback (OPS-7)', () => {
    const cmds = commands(upgrade);
    const backup = cmds.find((c) => c.includes('odw backup now'));
    expect(backup).toBe('docker compose -f docker/compose.yaml exec odw odw backup now --dir /data/backups');
    expect(cmds.some((c) => c.includes('odw backup verify /data/backups/'))).toBe(true);
    expect(cmds.some((c) => c.includes('odw restore /data/backups/'))).toBe(true);
    for (const c of cmds) expect(c, c).not.toContain('compose.backup.yaml');
  });

  it('lists GitLab and GitHub Enterprise Server as available, with their outbound hosts (OPS-8)', () => {
    expect(doc).not.toMatch(/not available yet|planned for P7/);
    expect(doc).toContain('GitHub Enterprise Server');
    expect(doc).toContain('`ODW_GITHUB_BASE_URL`');
    expect(doc).toContain('`ODW_GITLAB_BASE_URL`');
    const requirements = section(doc, '## Requirements');
    for (const host of ['`api.github.com`', '`github.com`', '`api.bitbucket.org`', '`bitbucket.org`', '`gitlab.com`']) expect(requirements).toContain(host);
    expect(requirements).toMatch(/GitHub\s+Enterprise Server host/);
    expect(requirements).toMatch(/self-managed GitLab host/);
  });
});

describe('.env.example', () => {
  it('points compose users at docker/.env and says the dev server loads no .env file (OPS-5)', () => {
    const head = read('.env.example').split('\n').slice(0, 6).join('\n');
    expect(head).toContain('docker/.env');
    expect(head).toMatch(/loads no\s+(#\s*)?\.env file/);
    expect(head).not.toMatch(/Copy to \.env for local use/);
  });
});

describe('CHANGELOG.md upgrade note', () => {
  it('says an affected Wrapped snapshot reports data_changed on every read, not once (MC-3)', () => {
    // A read recomputes the digest and compares it with the stored one, which no read rewrites (P5-A16).
    const note = section(read('CHANGELOG.md'), '### Upgrade note');
    expect(note).not.toMatch(/`data_changed`\)\s+once/);
    const snapshotParagraphs = note.split('\n\n').filter((p) => p.includes('`data_changed`'));
    expect(snapshotParagraphs.length).toBeGreaterThanOrEqual(2);
    for (const p of snapshotParagraphs) expect(p.replace(/\s+/g, ' '), p).toContain('on every read');
  });
});

describe('docs/privacy.md', () => {
  it('ties the host check to the instance, not to the connection name (MC-2)', () => {
    const doc = read('docs/privacy.md').replace(/\s+/g, ' ');
    expect(doc).toContain("The instance's host is checked before a connection is created");
    expect(doc).not.toMatch(/never sent to a provider\. Its host/);
  });
});
