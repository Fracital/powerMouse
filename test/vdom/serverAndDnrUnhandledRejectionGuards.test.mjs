import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const rewritesSource = fs.readFileSync('src/server/rewrites.ts', 'utf8');
const dnrIndexSource = fs.readFileSync('src/extensions/dnr/index.ts', 'utf8');

test('rewrites cache put catches rejections', () => {
	assert.ok(
		rewritesSource.includes(
			'void rewrites.put(await keyPromise, output).catch(() => {});',
		),
		'expected .catch() on fire-and-forget rewrites.put()',
	);
});

test('extensions dnr updateSessionRules catches rejections', () => {
	assert.ok(
		dnrIndexSource.includes(
			'addRules: compiled.session,\n\t\t\t})\n\t\t\t.catch(() => {});',
		),
		'expected .catch() on fire-and-forget engine.updateSessionRules()',
	);
});
