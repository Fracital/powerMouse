import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('ResumableRuntime and ScopedCSS guard __proto__ writes in clone, storage, globals, and computed styles', () => {
	const resumable = fs.readFileSync('src/vdom/ResumableRuntime.ts', 'utf8');
	assert.match(
		resumable,
		/if \(k === '__proto__'\) \{\s*Object\.defineProperty\(out, k, \{/,
		'safeJsonClone must define own __proto__ data property',
	);
	assert.match(
		resumable,
		/function readStorageEntries[\s\S]*?const out: Record<string, string> = Object\.create\(null\);/,
		'readStorageEntries must use Object.create(null)',
	);
	assert.match(
		resumable,
		/const globals: Record<string, unknown> = Object\.create\(null\);/,
		'globals diff map must use Object.create(null)',
	);

	const scoped = fs.readFileSync('src/vdom/ScopedCSS.ts', 'utf8');
	assert.match(
		scoped,
		/const obj: Record<string, string> = Object\.create\(null\);\s*for \(const \[k, v\] of merged\)/,
		'ScopedCSS merged computed style object must use Object.create(null)',
	);
});
