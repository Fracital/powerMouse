import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const source = fs.readFileSync('src/server/blocker.ts', 'utf8');

test('blocker.ts guards STORED_AT header against Infinity and negative values', () => {
	assert.ok(
		source.includes('const rawAt = Number(engine.headers.get(STORED_AT));') &&
			source.includes('at: Number.isFinite(rawAt) && rawAt > 0 ? rawAt : 0,'),
		'expected finite non-negative guard on STORED_AT',
	);
});
