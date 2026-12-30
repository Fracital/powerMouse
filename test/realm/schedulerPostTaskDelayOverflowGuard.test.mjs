import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('scheduler.postTask clamps finite positive delay to 0x7fffffff', () => {
	const src = fs.readFileSync('src/vdom/WorkerBrowserParityApis.ts', 'utf8');
	assert.match(
		src,
		/const delay =\s*Number\.isFinite\(rawDelay\) && rawDelay > 0\s*\? Math\.min\(rawDelay, 0x7fffffff\)\s*: 0;/,
	);
});
