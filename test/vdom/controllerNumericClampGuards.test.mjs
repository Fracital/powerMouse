import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('controller extensions clamp() and index rewriteWorkers/rewriteTimeout guard non-finite values', () => {
	const extSrc = fs.readFileSync('src/controller/extensions.ts', 'utf8');
	assert.ok(
		extSrc.includes(
			'const clamp = (value: number, low: number, high: number) =>\n\tNumber.isFinite(value)\n\t\t? Math.min(high, Math.max(low, Math.round(value)))\n\t\t: low;',
		),
	);

	const clamp = (value, low, high) =>
		Number.isFinite(value)
			? Math.min(high, Math.max(low, Math.round(value)))
			: low;
	assert.equal(clamp(Number.NaN, 10, 100), 10);
	assert.equal(clamp(Number.POSITIVE_INFINITY, 10, 100), 10);
	assert.equal(clamp(55.6, 10, 100), 56);
	assert.equal(clamp(-5, 10, 100), 10);
	assert.equal(clamp(500, 10, 100), 100);

	const indexSrc = fs.readFileSync('src/controller/index.ts', 'utf8');
	assert.ok(
		indexSrc.includes(
			'rawRewriteWorkers !== undefined && Number.isFinite(rawRewriteWorkers)',
		),
	);
	assert.ok(
		indexSrc.includes(
			'rawRewriteTimeout !== undefined && Number.isFinite(rawRewriteTimeout)',
		),
	);
});
