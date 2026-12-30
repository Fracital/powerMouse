import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('ScopedCSS getComputedStyle merged map uses Object.create(null)', () => {
	const src = fs.readFileSync(
		new URL('../../src/vdom/ScopedCSS.ts', import.meta.url),
		'utf8',
	);
	assert.match(
		src,
		/const obj: Record<string, string> = Object\.create\(null\);\s*for \(const \[k, v\] of merged\)/,
	);
});
