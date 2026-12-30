import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('controller shadow disk cache passes null body for 204/205/304 responses', () => {
	const src = fs.readFileSync('src/controller/index.ts', 'utf8');
	assert.ok(
		src.includes(
			'status === 204 || status === 205 || status === 304\n\t\t\t\t\t\t\t\t\t\t\t\t\t\t? null\n\t\t\t\t\t\t\t\t\t\t\t\t\t\t: copied,',
		),
	);
});
