import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('vdomWorker storage maps and WorkerDomBridge header maps use Object.create(null)', () => {
	const workerSrc = fs.readFileSync(
		new URL('../../src/vdom/vdomWorker.ts', import.meta.url),
		'utf8',
	);
	const storageMatches = workerSrc.match(
		/name: 'localStorage' \| 'sessionStorage',\s*\): Record<string, string> => \{\s*const out: Record<string, string> = Object\.create\(null\);/g,
	);
	assert.equal(storageMatches?.length, 2);

	const bridgeSrc = fs.readFileSync(
		new URL('../../src/vdom/WorkerDomBridge.ts', import.meta.url),
		'utf8',
	);
	const headerMatches = bridgeSrc.match(
		/const out: Record<string, string> = Object\.create\(null\);\s*for \(const \[, \[k, v\]\] of byLower\)/g,
	);
	assert.equal(headerMatches?.length, 2);
	assert.match(
		bridgeSrc,
		/const headers: Record<string, string> = Object\.create\(null\);\s*for \(const \[k, v\] of this\.requestHeaders\)/,
	);
});
