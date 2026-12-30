import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('cache.ts ignores negative and non-finite Age header values and guards storedAt', () => {
	const src = fs.readFileSync('src/server/cache.ts', 'utf8');
	assert.match(
		src,
		/const parseAge = \(value: string \| null\): number => \{\s*const n = Number\(value\);\s*return Number\.isFinite\(n\) && n > 0 \? n : 0;\s*\};/,
	);
	assert.match(
		src,
		/const storedAt = Number\.isFinite\(rawStoredAt\) \? rawStoredAt : Date\.now\(\);/,
	);
	const uses = src.match(/parseAge\(headers\.get\('age'\)\)/g);
	assert.equal(uses?.length, 2);
});
