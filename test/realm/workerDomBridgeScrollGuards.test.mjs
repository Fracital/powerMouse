import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const source = fs.readFileSync('src/vdom/WorkerDomBridge.ts', 'utf8');

test('WorkerDomBridge scrollTo and scrollBy read options once and guard non-finite deltas', () => {
	const start = source.indexOf('const scrollTo = (');
	assert.ok(start !== -1, 'expected scrollTo helper');
	const slice = source.slice(start, start + 1900);
	assert.ok(
		slice.includes('const rawLeft = xOrOpts.left;') &&
			slice.includes('const rawTop = xOrOpts.top;') &&
			slice.includes('const rawBehavior = xOrOpts.behavior;'),
		'expected single-read locals in scrollTo',
	);
	assert.ok(
		slice.includes('const rawLeft = Number(xOrOpts.left);') &&
			slice.includes('const rawTop = Number(xOrOpts.top);') &&
			slice.includes('Number.isFinite(rawLeft) ? rawLeft : 0') &&
			slice.includes('Number.isFinite(rawTop) ? rawTop : 0') &&
			slice.includes('Number.isFinite(rawX) ? rawX : 0') &&
			slice.includes('Number.isFinite(rawY) ? rawY : 0'),
		'expected finite guards in scrollBy',
	);
});
