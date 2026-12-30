import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const source = fs.readFileSync('src/server/cache.ts', 'utf8');

test('HttpCache guards STORED_AT, Age, and Content-Length header numbers against NaN/Infinity/negative', () => {
	assert.ok(
		source.includes('const rawStoredAt = Number(headers.get(STORED_AT));') &&
			source.includes(
				'Number.isFinite(rawStoredAt) ? rawStoredAt : Date.now()',
			),
		'expected finite guard on STORED_AT',
	);
	assert.ok(
		source.includes("const rawAge = Number(headers.get('age'));") &&
			source.includes('Number.isFinite(rawAge) && rawAge > 0 ? rawAge : 0'),
		'expected finite non-negative guard on Age',
	);
	assert.ok(
		source.includes(
			"const rawSize = Number(response.headers.get('content-length'));",
		) &&
			source.includes(
				'let size = Number.isFinite(rawSize) && rawSize > 0 ? rawSize : 0;',
			),
		'expected finite non-negative guard on Content-Length',
	);
});
