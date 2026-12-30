import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('controller scroll, delta, parseMaxAge, and rule priority guard non-finite numbers', () => {
	const justSrc = fs.readFileSync('src/controller/justCallStomp.ts', 'utf8');
	assert.doesNotMatch(justSrc, /this\.step\(Number\(told\.delta\) \|\| 0/);
	assert.match(justSrc, /Number\.isFinite\(sx\) \? sx : 0/);
	assert.match(
		justSrc,
		/Number\.isFinite\(delta\) \? Math\.trunc\(delta\) : 0/,
	);

	const idxSrc = fs.readFileSync('src/controller/index.ts', 'utf8');
	assert.match(
		idxSrc,
		/const value = Number\(cc\.slice\(start, i\)\);\s*return Number\.isFinite\(value\) \? value : null;/,
	);

	const extSrc = fs.readFileSync('src/controller/extensions.ts', 'utf8');
	assert.match(
		extSrc,
		/priority: Number\.isFinite\(rawPriority\) \? rawPriority : 100,/,
	);
});
