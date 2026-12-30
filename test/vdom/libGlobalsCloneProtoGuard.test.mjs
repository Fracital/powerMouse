import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('libGlobals cloneData() defines __proto__ as an own data property', () => {
	const src = fs.readFileSync('src/libGlobals.ts', 'utf8');
	assert.match(
		src,
		/const cloned = cloneData\(\(value as Record<string, unknown>\)\[key\]\);\s*if \(key === '__proto__'\) \{\s*Object\.defineProperty\(copy, key,/,
	);
});
