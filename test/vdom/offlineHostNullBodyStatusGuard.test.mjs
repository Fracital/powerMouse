import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('demo/offline/host.mjs passes null body for 204/205/304 responses', () => {
	const src = fs.readFileSync('demo/offline/host.mjs', 'utf8');
	assert.match(
		src,
		/const nullBody =\s*data\.status === 204 \|\| data\.status === 205 \|\| data\.status === 304;\s*wait\.resolve\(\s*new Response\(nullBody \? null : data\.body,/,
	);
});
