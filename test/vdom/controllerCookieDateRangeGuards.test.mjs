import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('controller direct cookie store clamps Date.toISOString bounds and ignores empty Max-Age', () => {
	const src = fs.readFileSync('src/controller/index.ts', 'utf8');
	assert.match(
		src,
		/Number\.isFinite\(rec\.expires\) &&\s*Math\.abs\(rec\.expires\) <= 8\.64e15/,
	);
	assert.match(src, /else if \(aKey === 'max-age' && aVal\)/);
	assert.match(
		src,
		/const rawExpires = now \+ secs \* 1000;\s*expiresMs = Number\.isFinite\(rawExpires\)\s*\? Math\.min\(rawExpires, 8\.64e15\)\s*: 8\.64e15;/,
	);
	assert.match(src, /expiresMs = Math\.min\(ms, 8\.64e15\);/);
});
