import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('controller parseMaxAge rejects non-finite digit overflow', () => {
	const src = fs.readFileSync('src/controller/index.ts', 'utf8');
	assert.match(
		src,
		/if \(i > start\) \{\s*const value = Number\(cc\.slice\(start, i\)\);\s*return Number\.isFinite\(value\) \? value : null;\s*\}/,
	);
});
