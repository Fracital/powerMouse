import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('permissionCalls copy() uses null-prototype object and Object.hasOwn', () => {
	const src = fs.readFileSync(
		'src/inject/dom/modules/permissionCalls.ts',
		'utf8',
	);
	assert.match(
		src,
		/const out: Record<string, unknown> = Object\.create\(null\);\s*for \(const key in from\)\s*if \(Object\.hasOwn\(from, key\)\)\s*out\[key\] = copy\(/,
	);
});
