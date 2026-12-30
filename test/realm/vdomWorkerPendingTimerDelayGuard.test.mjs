import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('vdomWorker pendingTimers resume guards non-finite remainingMs', () => {
	const src = fs.readFileSync('src/vdom/vdomWorker.ts', 'utf8');
	assert.doesNotMatch(src, /const delay = Math\.max\(0, t\.remainingMs\);/);
	assert.match(
		src,
		/const rawDelay = Number\(t\.remainingMs\);\s*const delay = Number\.isFinite\(rawDelay\) \? Math\.max\(0, rawDelay\) : 0;/,
	);
});
