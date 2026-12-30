import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('ScopedCSS evaluates min() and max() iteratively without argument spreading', () => {
	const src = fs.readFileSync('src/vdom/ScopedCSS.ts', 'utf8');
	assert.doesNotMatch(src, /Math\.min\(\.\.\.args\)/);
	assert.doesNotMatch(src, /Math\.max\(\.\.\.args\)/);
	assert.match(
		src,
		/for \(let i = 1; i < args\.length; i\+\+\) val = Math\.min\(val, args\[i\]\);/,
	);
	assert.match(
		src,
		/for \(let i = 1; i < args\.length; i\+\+\) val = Math\.max\(val, args\[i\]\);/,
	);
});
