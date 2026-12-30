import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

test('extension registry storage select uses Object.hasOwn against prototype keys', () => {
	const src = readFileSync(
		resolve('src/server/extensions/registry.ts'),
		'utf8',
	);
	assert.match(
		src,
		/if \(typeof keys === 'string'\) \{\s*if \(Object\.hasOwn\(data, keys\)\) out\[keys\] = copy\(data\[keys\]\);/,
	);
	assert.match(
		src,
		/const k = String\(key\);\s*if \(Object\.hasOwn\(data, k\)\) out\[k\] = copy\(data\[k\]\);/,
	);
	assert.match(
		src,
		/out\[key\] = Object\.hasOwn\(data, key\)\s*\?\s*copy\(data\[key\]\)\s*:\s*copy\(fallback\);/,
	);
});
