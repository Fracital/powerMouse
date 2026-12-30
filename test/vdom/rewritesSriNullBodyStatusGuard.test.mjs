import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('rewrites.ts SRI check passes null body for 204, 205, and 304 responses', () => {
	const src = readFileSync('src/server/rewrites.ts', 'utf8');
	assert.match(
		src,
		/status === 204 \|\| status === 205 \|\| status === 304 \? null : bytes/,
	);
});
