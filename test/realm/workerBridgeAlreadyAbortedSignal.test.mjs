import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('WorkerDomBridge binaryFetch race rejects immediately on already-aborted signal', () => {
	const src = fs.readFileSync(
		new URL('../../src/vdom/WorkerDomBridge.ts', import.meta.url),
		'utf8',
	);
	assert.match(
		src,
		/if \(signal\) \{\s*if \(signal\.aborted\) throw getAbortReason\(signal\);\s*let onAbort:/,
	);
});
