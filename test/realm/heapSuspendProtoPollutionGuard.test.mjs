import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('HeapSuspend guards __proto__ writes in globals map and deserialized object/global hydration', () => {
	const src = fs.readFileSync('src/vdom/HeapSuspend.ts', 'utf8');
	assert.match(
		src,
		/const globals: Record<string, HeapValue> = Object\.create\(null\);/,
		'capture globals map must use Object.create(null)',
	);
	assert.match(
		src,
		/if \(k === '__proto__'\) \{\s*RealmObject\.defineProperty\(target, k, \{/,
		'object deserialization must define own __proto__ data property',
	);
	assert.match(
		src,
		/for \(const \[k, v\] of Object\.entries\(heap\.globals\)\) \{\s*if \(k === '__proto__'\) continue;/,
		'global hydration must skip __proto__ key',
	);
});
