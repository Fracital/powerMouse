import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

test('rareReads and calledHooks use null-prototype lookup tables', () => {
	const rareReads = readFileSync(
		resolve('src/inject/dom/rareReads.ts'),
		'utf8',
	);
	assert.match(
		rareReads,
		/const OPAQUE_REFUSALS: Record<string, string> = \{\s*__proto__: null as never,/,
	);
	const calledHooks = readFileSync(
		resolve('src/inject/dom/calledHooks.ts'),
		'utf8',
	);
	assert.match(
		calledHooks,
		/const LEGACY_TYPES: Record<string, number> = \{\s*__proto__: null as never,/,
	);
});
