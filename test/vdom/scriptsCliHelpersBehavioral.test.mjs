import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('nightly-version.mjs prints g-prefixed commit tag and sortable nightly semver', () => {
	const sha = execFileSync('git', ['rev-parse', '--short=7', 'HEAD'], {
		encoding: 'utf8',
	}).trim();
	const pkgVersion = JSON.parse(readFileSync('package.json', 'utf8')).version;
	const base = pkgVersion.split('-')[0];

	const commitTag = execFileSync(
		process.execPath,
		['scripts/nightly-version.mjs', '--commit'],
		{ encoding: 'utf8' },
	).trim();
	assert.equal(commitTag, `g${sha}`);

	const nightly = execFileSync(
		process.execPath,
		['scripts/nightly-version.mjs'],
		{ encoding: 'utf8' },
	).trim();
	assert.match(
		nightly,
		new RegExp(`^${base.replaceAll('.', '\\.')}-nightly\\.\\d{12}\\.g${sha}$`),
	);
});

test('check-prose.mjs validates --commits usage and clean HEAD commit', () => {
	const missingArgs = spawnSync(
		process.execPath,
		['scripts/check-prose.mjs', '--commits'],
		{ encoding: 'utf8' },
	);
	assert.equal(missingArgs.status, 2);
	assert.match(missingArgs.stderr, /usage:/);

	const clean = spawnSync(
		process.execPath,
		['scripts/check-prose.mjs', '--commits', 'HEAD~1', 'HEAD'],
		{ encoding: 'utf8' },
	);
	assert.equal(clean.status, 0);
	assert.match(clean.stdout, /commit messages ok/);
});
