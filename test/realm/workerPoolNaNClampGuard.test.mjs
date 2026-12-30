import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const source = fs.readFileSync('src/vdom/WorkerPool.ts', 'utf8');

test('WorkerPool guards constructor options, prewarm, and evictIdleWorkers against NaN/Infinity', () => {
	assert.ok(
		source.includes('const rawMaxActive = opts.maxActiveWorkers') &&
			source.includes('Number.isFinite(rawMaxActive)'),
		'expected finite guard on maxActiveWorkers',
	);
	assert.ok(
		source.includes('const rawMaxIdle = opts.maxIdleWorkers') &&
			source.includes('Number.isFinite(rawMaxIdle)'),
		'expected finite guard on maxIdleWorkers',
	);
	assert.ok(
		source.includes('const rawFreezeAfter = opts.freezeAfterMs') &&
			source.includes('Number.isFinite(rawFreezeAfter)'),
		'expected finite guard on freezeAfterMs',
	);
	assert.ok(
		source.includes('const rawIdleEvict = opts.idleEvictMs;') &&
			source.includes('Number.isFinite(rawIdleEvict)'),
		'expected single-read finite guard on idleEvictMs',
	);
	assert.ok(
		source.includes('const requested = Number.isFinite(count)'),
		'expected finite guard on prewarm(count)',
	);
	assert.ok(
		source.includes('const keep = Number.isFinite(maxToKeep)'),
		'expected finite guard on evictIdleWorkers(maxToKeep)',
	);
});
