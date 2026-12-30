import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('WorkerDomBridge XHR and AbortSignal.timeout clamp delays to 32-bit signed max', () => {
	const src = readFileSync('src/vdom/WorkerDomBridge.ts', 'utf8');
	assert.match(
		src,
		/if \(this\.timeout > 0 && Number\.isFinite\(this\.timeout\)\)/,
	);
	assert.match(src, /Math\.min\(this\.timeout, 0x7fffffff\)/);
	assert.match(src, /const delay = Math\.min\(rawMs, 0x7fffffff\);/);
});
