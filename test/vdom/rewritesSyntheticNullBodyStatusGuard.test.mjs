import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const source = fs.readFileSync('src/server/rewrites.ts', 'utf8');

test('rewrites.ts synthetic response passes null body for 204/205/304', () => {
	const idx = source.indexOf(
		'const isNullBody = status === 204 || status === 205 || status === 304;',
	);
	assert.ok(idx !== -1, 'expected isNullBody check on synthetic response');
	const slice = source.slice(idx, idx + 1200);
	assert.ok(
		slice.includes(
			'const stand = new Response(isNullBody ? null : rawBytes,',
		) &&
			slice.includes(
				'isNullBody ? null : output === false ? rawBytes : output,',
			),
		'expected both synthetic Response constructors to pass null for null-body statuses',
	);
});
