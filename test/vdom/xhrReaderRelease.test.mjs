import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const root = resolve(import.meta.dirname, '../..');
const norm = (s) => s.replace(/\s+/g, ' ');

test('DOM XMLHttpRequest releases response body reader lock in finally', () => {
	const src = norm(
		readFileSync(
			resolve(root, 'src/inject/dom/modules/XMLHttpRequest.ts'),
			'utf8',
		),
	);
	assert.ok(
		src.includes(
			'const reader = response.body.getReader(); const chunks: Uint8Array[] = []; let loaded = 0; let lastProgress = 0; try { for (;;) {',
		),
		'DOM XMLHttpRequest must wrap reader.read() loop in try/finally',
	);
	assert.ok(
		src.includes(
			'reader.cancel().catch(() => {}); return; } } } } finally { try { reader.releaseLock(); } catch {',
		),
		'DOM XMLHttpRequest must release reader lock in finally',
	);
});
