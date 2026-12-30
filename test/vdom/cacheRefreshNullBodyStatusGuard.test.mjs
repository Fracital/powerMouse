import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const source = fs.readFileSync('src/server/cache.ts', 'utf8');

test('HttpCache.refresh uses null body for 204/205/304 status codes', () => {
	assert.ok(
		source.includes('const nullBody =') &&
			source.includes(
				'stored.status === 204 || stored.status === 205 || stored.status === 304;',
			) &&
			source.includes(
				'const body = nullBody ? null : await stored.arrayBuffer();',
			),
		'expected null body guard in HttpCache.refresh()',
	);
});
