import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const commitsSource = fs.readFileSync('demo/commits.js', 'utf8');
const cacheSource = fs.readFileSync('src/server/cache.ts', 'utf8');

test('demo commits guards retry-after and uses finite github.reset', () => {
	assert.ok(
		commitsSource.includes(
			'const after = Number.isFinite(rawAfter) && rawAfter > 0 ? rawAfter : 0;',
		) && commitsSource.includes('github.remaining === 0 && github.reset > now'),
		'expected finite positive retry-after and github.reset usage',
	);
});

test('server cache contentRange enforces safe non-negative integers', () => {
	assert.ok(
		cacheSource.includes('Number.isSafeInteger(from)') &&
			cacheSource.includes('Number.isSafeInteger(to)') &&
			cacheSource.includes('Number.isSafeInteger(size)'),
		'expected safe integer bounds in contentRange()',
	);
});
