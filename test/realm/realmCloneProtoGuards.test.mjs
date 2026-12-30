import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('realm clone helpers define __proto__ as an own data property', () => {
	const idbSrc = fs.readFileSync('src/realm/mdnIndexedDbAndWorkers.ts', 'utf8');
	assert.match(
		idbSrc,
		/const cloned = cloneValue\(\(value as Record<string, unknown>\)\[key\], visited\);\s*if \(key === '__proto__'\) \{\s*Object\.defineProperty\(out, key,/,
	);

	const streamsSrc = fs.readFileSync('src/realm/mdnStreamsCrypto.ts', 'utf8');
	assert.match(
		streamsSrc,
		/const cloned = clonePlainData\(\s*\(value as Record<string, unknown>\)\[key\],\s*seen,\s*\);\s*if \(key === '__proto__'\) \{\s*Object\.defineProperty\(out, key,/,
	);
	assert.match(
		streamsSrc,
		/if \(key === '__proto__'\) \{\s*Object\.defineProperty\(copy, key,/,
	);
});
