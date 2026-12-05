import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { analyticsSettings, DEFAULT_ANALYTICS_SETTINGS, isAnalyticsScope, isExclusionMode, isForkCredit, openDatabase, runMigrations, settings, SETTING_KEYS, type DatabaseHandle } from './index.js';

let dir: string;
let handle: DatabaseHandle;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'odw-db-settings-'));
  handle = openDatabase(join(dir, 'odw.db'));
  runMigrations(handle.db);
});

afterEach(() => {
  handle.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('analyticsSettings', () => {
  it('returns the §10.1 defaults on a fresh database', () => {
    expect(analyticsSettings.get(handle.db)).toEqual({ defaultScope: 'all_branches', repoScopeOverrides: {}, exclusionMode: 'sha_set', forkCredit: 'upstream' });
    expect(analyticsSettings.get(handle.db)).toEqual(DEFAULT_ANALYTICS_SETTINGS);
  });

  it('stores and reads back each setting', () => {
    analyticsSettings.setDefaultScope(handle.db, 'default_branch');
    analyticsSettings.setExclusionMode(handle.db, 'this_copy_only');
    analyticsSettings.setForkCredit(handle.db, 'both');
    expect(analyticsSettings.get(handle.db)).toEqual({ defaultScope: 'default_branch', repoScopeOverrides: {}, exclusionMode: 'this_copy_only', forkCredit: 'both' });
  });

  it('falls back to the default for each invalid stored value', () => {
    settings.set(handle.db, SETTING_KEYS.defaultScope, 'everything');
    settings.set(handle.db, SETTING_KEYS.exclusionMode, 3);
    settings.set(handle.db, SETTING_KEYS.forkCredit, null);
    settings.set(handle.db, SETTING_KEYS.repoScopeOverrides, ['r1']);
    expect(analyticsSettings.get(handle.db)).toEqual(DEFAULT_ANALYTICS_SETTINGS);
  });

  it('sets, replaces and clears per-repository overrides, deleting the key when none remain', () => {
    expect(analyticsSettings.setRepoScopeOverride(handle.db, 'r2', 'default_branch')).toEqual({ r2: 'default_branch' });
    expect(analyticsSettings.setRepoScopeOverride(handle.db, 'r1', 'all_branches')).toEqual({ r1: 'all_branches', r2: 'default_branch' });
    expect(analyticsSettings.setRepoScopeOverride(handle.db, 'r2', 'all_branches')).toEqual({ r1: 'all_branches', r2: 'all_branches' });
    expect(Object.keys(analyticsSettings.get(handle.db).repoScopeOverrides)).toEqual(['r1', 'r2']);
    expect(analyticsSettings.setRepoScopeOverride(handle.db, 'r1', null)).toEqual({ r2: 'all_branches' });
    expect(analyticsSettings.setRepoScopeOverride(handle.db, 'missing', null)).toEqual({ r2: 'all_branches' });
    expect(analyticsSettings.setRepoScopeOverride(handle.db, 'r2', null)).toEqual({});
    expect(settings.get(handle.db, SETTING_KEYS.repoScopeOverrides)).toBeUndefined();
  });

  it('drops malformed stored override entries on read and on the next write', () => {
    settings.set(handle.db, SETTING_KEYS.repoScopeOverrides, { r1: 'default_branch', r2: 'sideways', r3: 7, '': 'all_branches' });
    expect(analyticsSettings.get(handle.db).repoScopeOverrides).toEqual({ r1: 'default_branch' });
    analyticsSettings.setRepoScopeOverride(handle.db, 'r4', 'all_branches');
    expect(settings.get(handle.db, SETTING_KEYS.repoScopeOverrides)).toEqual({ r1: 'default_branch', r4: 'all_branches' });
  });

  it('rejects invalid values with a TypeError and writes nothing', () => {
    expect(() => analyticsSettings.setDefaultScope(handle.db, 'per_repo' as never)).toThrow(TypeError);
    expect(() => analyticsSettings.setExclusionMode(handle.db, 'hide' as never)).toThrow(TypeError);
    expect(() => analyticsSettings.setForkCredit(handle.db, 'fork' as never)).toThrow(TypeError);
    expect(() => analyticsSettings.setRepoScopeOverride(handle.db, '', 'all_branches')).toThrow(TypeError);
    expect(() => analyticsSettings.setRepoScopeOverride(handle.db, 'r1', 'mine' as never)).toThrow(TypeError);
    expect(analyticsSettings.get(handle.db)).toEqual(DEFAULT_ANALYTICS_SETTINGS);
  });

  it('exposes type guards for the stored values', () => {
    expect([isAnalyticsScope('all_branches'), isAnalyticsScope('default_branch'), isAnalyticsScope('per_repo'), isAnalyticsScope(1)]).toEqual([true, true, false, false]);
    expect([isExclusionMode('sha_set'), isExclusionMode('this_copy_only'), isExclusionMode(null)]).toEqual([true, true, false]);
    expect([isForkCredit('upstream'), isForkCredit('both'), isForkCredit('fork')]).toEqual([true, true, false]);
  });
});
