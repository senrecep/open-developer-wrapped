// Job types, payload schemas (zod), dedupe keys and priorities (§12.2).
import { z } from 'zod';

export const JOB_TYPES = [
  'connection.discover',
  'coverage.check',
  'repo.commits',
  'commit.stats',
  'commit.detail',
  'prs',
  'pr.details',
  'repo.languages',
  'connection.calendar',
] as const;
export type JobType = (typeof JOB_TYPES)[number];

const repoPayload = z.object({ repositoryId: z.string().min(1) }).strict();

/** A batch of at most 100 full SHAs of one repository; the batch id is its first SHA (dedupe). */
const shaBatchPayload = z
  .object({
    repositoryId: z.string().min(1),
    batch: z.string().min(1),
    shas: z
      .array(z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/))
      .min(1)
      .max(100),
  })
  .strict();

export const PAYLOAD_SCHEMAS = {
  'connection.discover': z.object({}).strict(),
  'coverage.check': z.object({}).strict(),
  'repo.commits': repoPayload,
  'commit.stats': shaBatchPayload,
  'commit.detail': shaBatchPayload,
  prs: z.object({}).strict(),
  'pr.details': z.object({ pullRequestId: z.string().min(1) }).strict(),
  'repo.languages': repoPayload,
  'connection.calendar': z.object({ year: z.number().int().min(1).max(9999) }).strict(),
} satisfies Record<JobType, z.ZodType>;

export type JobPayload<T extends JobType> = z.infer<(typeof PAYLOAD_SCHEMAS)[T]>;

export type JobSpec = {
  [T in JobType]: { type: T; payload: JobPayload<T> };
}[JobType];

/** Lower runs first. */
export const JOB_PRIORITY: Record<JobType, number> = {
  'connection.discover': 10,
  'coverage.check': 20,
  'repo.commits': 50,
  prs: 60,
  'pr.details': 70,
  'commit.stats': 80,
  'commit.detail': 80,
  'repo.languages': 90,
  'connection.calendar': 90,
};

export function isJobType(t: string): t is JobType {
  return (JOB_TYPES as readonly string[]).includes(t);
}

export function dedupeKey(connectionId: string, spec: JobSpec): string {
  switch (spec.type) {
    case 'connection.discover':
      return `discover:${connectionId}`;
    case 'coverage.check':
      return `coverage:${connectionId}`;
    case 'repo.commits':
      return `commits:${spec.payload.repositoryId}`;
    case 'commit.stats':
      return `stats:${spec.payload.repositoryId}:${spec.payload.batch}`;
    case 'commit.detail':
      return `detail:${spec.payload.repositoryId}:${spec.payload.batch}`;
    case 'prs':
      return `prs:${connectionId}`;
    case 'pr.details':
      return `prd:${spec.payload.pullRequestId}`;
    case 'repo.languages':
      return `lang:${spec.payload.repositoryId}`;
    case 'connection.calendar':
      return `cal:${connectionId}:${spec.payload.year}`;
  }
}

/** Validates a stored payload; throws a ZodError for a malformed one. */
export function parsePayload<T extends JobType>(type: T, raw: unknown): JobPayload<T> {
  return PAYLOAD_SCHEMAS[type].parse(raw) as JobPayload<T>;
}
