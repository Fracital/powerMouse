import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const root = resolve(import.meta.dirname, '../..');
const norm = (s) => s.replace(/\s+/g, ' ');

test('vdomCoreWasm cancels non-ok responses and clears wasmFetchPromise on failure', () => {
	const src = norm(
		readFileSync(resolve(root, 'src/vdom/vdomCoreWasm.ts'), 'utf8'),
	);
	assert.ok(
		src.includes(
			'if (!resp.ok) { await resp.body?.cancel?.().catch(() => {}); continue; }',
		),
		'preloadVdomCoreWasm must cancel non-ok response bodies',
	);
	assert.ok(
		src.includes(
			'if (!ok && wasmExports === null && wasmFetchPromise === currentPromise) { wasmFetchPromise = null; }',
		),
		'preloadVdomCoreWasm must clear wasmFetchPromise when loading fails',
	);
});

test('scopedCssWasm cancels non-ok responses and clears browserInitPromise on failure', () => {
	const src = norm(
		readFileSync(resolve(root, 'src/vdom/scopedCssWasm.ts'), 'utf8'),
	);
	assert.ok(
		src.includes(
			'if (!resp.ok) { await resp.body?.cancel().catch(() => {}); continue; }',
		),
		'initScopedCssWasmAsync must cancel non-ok response bodies',
	);
	assert.ok(
		src.includes(
			'if (!ok && cachedExports === null) browserInitPromise = null;',
		),
		'initScopedCssWasmAsync must clear browserInitPromise when loading fails',
	);
});
