import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('VirtualEventSource retry parsing ignores non-safe-integer values', () => {
	const src = fs.readFileSync('src/vdom/WorkerGraphicsMediaApis.ts', 'utf8');
	const m = src.match(
		/else if \(field === 'retry' && val\.length > 0\) \{[\s\S]*?\n\t\t\t\t\t\t\}/,
	);
	assert.ok(m, 'retry field handler should exist');
	assert.match(m[0], /const parsedRetry = Number\.parseInt\(val,\s*10\);/);
	assert.match(m[0], /if \(Number\.isSafeInteger\(parsedRetry\)\)/);
	assert.match(m[0], /this\._retryMs = parsedRetry;/);
});
