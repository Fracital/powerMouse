import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('ShadowFrame preloaded edge header maps use Object.create(null)', () => {
	const src = fs.readFileSync('src/vdom/ShadowFrame.ts', 'utf8');
	assert.match(
		src,
		/const headers: Record<string, string> = Object\.create\(null\);\s*for \(const \[k, v\] of hit\.headers\)/,
	);
	assert.match(
		src,
		/const hdrObj: Record<string, string> = Object\.create\(null\);\s*for \(const \[k, v\] of preloaded\.headers\)/,
	);
});
