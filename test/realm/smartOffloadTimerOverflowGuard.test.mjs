import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('smartOffload clamps scopedSetTimeout and scopedSetInterval delays to 0x7fffffff', () => {
	const src = fs.readFileSync('src/vdom/smartOffload.ts', 'utf8');
	assert.doesNotMatch(
		src,
		/Number\.isFinite\(delay\) \? Math\.max\(0, Number\(delay\)\) : 0,/,
	);
	const matches = src.match(
		/Math\.min\(0x7fffffff, Math\.max\(0, Number\(delay\)\)\)/g,
	);
	assert.equal(matches?.length, 2);
});
