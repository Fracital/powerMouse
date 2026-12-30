import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const root = resolve(import.meta.dirname, '../..');
const norm = (s) => s.replace(/\s+/g, ' ');

test('compileModule cancels initial response body and checks res.ok on streaming fallback', () => {
	const src = norm(readFileSync(resolve(root, 'src/wasm/module.ts'), 'utf8'));
	assert.ok(
		src.includes(
			'const res = await response; if (!res.ok) { await res.body?.cancel?.().catch(() => {}); throw new Error(`HTTP ${res.status} fetching ${href}`); }',
		),
		'compileModule must reuse initial response promise and cancel non-ok body when compileStreaming fails',
	);
	assert.ok(
		src.includes(
			'const retry = await fetch(href); if (!retry.ok) { await retry.body?.cancel?.().catch(() => {}); throw new Error(`HTTP ${retry.status} fetching ${href}`); }',
		),
		'compileModule fallback fetch must cancel non-ok response body and throw HTTP status error',
	);
});
