import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

test('scripts/demo-canaries.mjs generates canary JSON with static names and source-derived patterns', (t) => {
	const dir = mkdtempSync(join(tmpdir(), 'stomp-canaries-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const outPath = join(dir, 'canaries.json');

	const res = spawnSync(
		process.execPath,
		['scripts/demo-canaries.mjs', outPath],
		{ encoding: 'utf8' },
	);
	assert.equal(res.status, 0);

	const data = JSON.parse(readFileSync(outPath, 'utf8'));
	assert.ok(Array.isArray(data.canaries));
	assert.ok(data.canaries.length > 50);

	const byValue = new Map(data.canaries.map((c) => [c.value, c.reason]));
	assert.equal(byValue.get('STomp'), 'product name');
	assert.equal(byValue.get('powerMouse'), 'project name');
	assert.equal(byValue.get('holywisp'), 'the relay host');
	assert.ok(data.canaries.some((c) => c.value.startsWith('__stomp')));
	assert.ok(data.canaries.some((c) => c.value.startsWith('$stomp$')));
	assert.ok(data.canaries.some((c) => c.value.startsWith('x-stomp-')));
	for (const entry of data.canaries) {
		assert.equal(typeof entry.value, 'string');
		assert.ok(entry.value.length > 0);
		assert.equal(typeof entry.reason, 'string');
		assert.ok(entry.reason.length > 0);
	}
});

test('scripts/changelog.mjs check and dry-run fold succeed cleanly', () => {
	const check = spawnSync(
		process.execPath,
		['scripts/changelog.mjs', 'check'],
		{ encoding: 'utf8' },
	);
	assert.equal(check.status, 0);

	const foldDry = spawnSync(
		process.execPath,
		['scripts/changelog.mjs', 'fold', '--dry-run'],
		{ encoding: 'utf8' },
	);
	assert.equal(foldDry.status, 0);
});
