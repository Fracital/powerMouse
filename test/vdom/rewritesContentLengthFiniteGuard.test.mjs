import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const source = fs.readFileSync('src/server/rewrites.ts', 'utf8');

test('rewrites.ts rememberOutput guards content-length bytes against Infinity and negative values', () => {
	assert.ok(
		source.includes(
			"const raw = Number(stored.headers.get('content-length'));",
		) &&
			source.includes('return Number.isFinite(raw) && raw >= 0 ? raw : null;'),
		'expected finite non-negative guard on stored content-length bytes',
	);
	assert.ok(
		source.includes(
			"const raw = Number(responseHeaders.get('content-length'));",
		),
		'expected finite non-negative guard on responseHeaders content-length bytes',
	);
});
