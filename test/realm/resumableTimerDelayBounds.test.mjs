import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('ResumableRuntime clamps SSR setTimeout and setInterval delays to finite [min, 0x7fffffff]', () => {
	const src = fs.readFileSync(
		new URL('../../src/vdom/ResumableRuntime.ts', import.meta.url),
		'utf8',
	);
	assert.match(
		src,
		/const rawDelay = Number\(delay\);\s*const delayMs = Number\.isFinite\(rawDelay\)\s*\? Math\.min\(0x7fffffff, Math\.max\(0, rawDelay\)\)\s*: 0;/,
	);
	assert.match(
		src,
		/const rawDelay = Number\(delay\);\s*const delayMs = Number\.isFinite\(rawDelay\)\s*\? Math\.min\(0x7fffffff, Math\.max\(10, rawDelay\)\)\s*: 10;/,
	);
});
