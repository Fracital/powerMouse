import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('controller/extensions.ts rgbaOf rejects non-finite numeric components', () => {
	const src = fs.readFileSync('src/controller/extensions.ts', 'utf8');
	const start = src.indexOf('function rgbaOf(');
	assert.ok(start !== -1, 'rgbaOf should exist');
	const slice = src.slice(start, start + 650);
	assert.ok(
		slice.includes('parts.some((n) => !Number.isFinite(n))'),
		'rgbaOf should reject non-finite RGB/alpha components',
	);
});
