import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('deviceIds inputs, ofKind, and group member maps use Object.create(null)', () => {
	const src = readFileSync('src/inject/dom/deviceIds.ts', 'utf8');
	assert.match(
		src,
		/let inputs: Record<string, Set<string>> = Object\.create\(null\);/,
	);
	assert.match(
		src,
		/const ofKind: Record<string, Set<string>> = Object\.create\(null\);/,
	);
	assert.match(
		src,
		/if \(!members\) ofGroup\.set\(group, \(members = Object\.create\(null\)\)\);/,
	);
});
