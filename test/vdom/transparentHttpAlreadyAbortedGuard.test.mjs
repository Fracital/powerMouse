import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('transparentHttp aborts immediately when AbortSignal is already aborted', () => {
	const src = fs.readFileSync('src/transport/transparentHttp.ts', 'utf8');
	assert.match(
		src,
		/if \(signal\.aborted\) \{\s*onAbort\(\);\s*return headPromise;\s*\}/,
	);
});
