import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * Settings for the pull request dashboard, read from ~/.config/revu/config.json
 * on every list fetch so edits apply without a restart. Missing keys fall back
 * to the defaults below.
 */
export interface RevuConfig {
  /**
   * Accounts treated as automation, besides GitHub's own Bot accounts. Their
   * comments are not "activity", and PRs they open are code-gen PRs: left out
   * of the review list and only counted.
   */
  bots: string[];
  /** A PR is a migration PR when a changed file matches one of these regexes. */
  migrationPaths: string[];
  /** A PR is a replication PR when a changed file matches one of these regexes... */
  replicationPaths: string[];
  /** ...or it is in one of these repos (owner/name) and not opened by a bot... */
  replicationRepos: string[];
  /** ...or one of these teams (slugs) was asked to review it. */
  replicationTeams: string[];
}

export const CONFIG_FILE = join(homedir(), '.config', 'revu', 'config.json');

export const DEFAULT_CONFIG: RevuConfig = {
  bots: ['devops-albert-cicd', 'devops-albert', 'albert-atlantisbot'],
  // Django: <app>/migrations/0042_some_change.py
  migrationPaths: ['(^|/)migrations/\\d{4}_[^/]*\\.py$'],
  replicationPaths: ['(^|/)replication/', '(^|/)albert_pgreplicator/'],
  replicationRepos: ['meetalbert/looker', 'meetalbert/albert-dbt-analytics-transforms'],
  replicationTeams: ['codeowners-replication'],
};

export async function loadConfig(file = CONFIG_FILE): Promise<RevuConfig> {
  const text = await readFile(file, 'utf8').catch(() => null);
  if (text === null) return DEFAULT_CONFIG;
  let user: Partial<RevuConfig>;
  try {
    user = JSON.parse(text);
  } catch (err) {
    throw new Error(`${file} is not valid JSON: ${(err as Error).message}`);
  }
  const config = { ...DEFAULT_CONFIG, ...user };
  for (const key of ['migrationPaths', 'replicationPaths'] as const) {
    for (const pattern of config[key]) {
      try {
        new RegExp(pattern);
      } catch {
        throw new Error(`${file}: ${key} has an invalid regex: ${pattern}`);
      }
    }
  }
  return config;
}
