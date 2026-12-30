import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('ResumableRuntime safeJsonClone guards invalid Date before toISOString()', () => {
	const src = fs.readFileSync('src/vdom/ResumableRuntime.ts', 'utf8');
	assert.match(
		src,
		/if \(obj instanceof Date\) \{\s*const ts = obj\.getTime\(\);\s*return Number\.isFinite\(ts\) && Math\.abs\(ts\) <= 8\.64e15\s*\? obj\.toISOString\(\)\s*: null;\s*\}/,
	);
});
