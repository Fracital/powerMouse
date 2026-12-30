import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const root = resolve(import.meta.dirname, '../..');
const norm = (s) => s.replace(/\s+/g, ' ');

test('js2wasmLoader frees srcPtr in finally if second writeBytes fails', () => {
	const src = norm(
		readFileSync(resolve(root, 'src/vdom/js2wasmLoader.ts'), 'utf8'),
	);
	assert.ok(
		src.includes(
			'let srcPtr = 0; let urlPtr = 0; try { srcPtr = writeBytes(ex, srcBytes); urlPtr = writeBytes(ex, urlBytes);',
		),
		'compileJsWithRust must allocate urlPtr inside try/finally so srcPtr is freed on failure',
	);
	assert.ok(
		src.includes(
			'let srcPtr = 0; let idPtr = 0; try { srcPtr = writeBytes(ex, srcBytes); idPtr = writeBytes(ex, idBytes);',
		),
		'liftScopesWithRust must allocate idPtr inside try/finally so srcPtr is freed on failure',
	);
});
