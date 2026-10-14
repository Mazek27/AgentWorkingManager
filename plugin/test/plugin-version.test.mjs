import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// The plugin version lives in three files; parallel tickets bump it and
// renumber at merge time, so a missed file would ship a mismatched version.
const PLUGIN_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = join(PLUGIN_DIR, '..');

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));

const SEMVER = /^\d+\.\d+\.\d+$/;

describe('plugin version files', () => {
  const pluginJson = readJson(join(PLUGIN_DIR, '.claude-plugin', 'plugin.json'));
  const packageJson = readJson(join(PLUGIN_DIR, 'package.json'));
  const marketplace = readJson(join(REPO_ROOT, '.claude-plugin', 'marketplace.json'));
  const entries = marketplace.plugins.filter((p) => p.name === 'awm');

  it('the marketplace lists the awm plugin exactly once, pointing at ./plugin', () => {
    expect(entries).toHaveLength(1);
    expect(entries[0].source).toBe('./plugin');
    expect(pluginJson.name).toBe('awm');
  });

  it('plugin.json, plugin/package.json and the marketplace entry carry the same semver version', () => {
    const versions = {
      'plugin/.claude-plugin/plugin.json': pluginJson.version,
      'plugin/package.json': packageJson.version,
      '.claude-plugin/marketplace.json (awm)': entries[0]?.version,
    };
    for (const version of Object.values(versions)) expect(version).toMatch(SEMVER);
    expect(versions).toEqual({
      'plugin/.claude-plugin/plugin.json': pluginJson.version,
      'plugin/package.json': pluginJson.version,
      '.claude-plugin/marketplace.json (awm)': pluginJson.version,
    });
  });
});
