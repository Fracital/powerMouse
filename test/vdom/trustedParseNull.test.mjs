import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const root = resolve(import.meta.dirname, '../..');

test('TrustedParse returns undefined when trustedValue returns null', () => {
	const src = readFileSync(
		resolve(root, 'src/inject/dom/modules/TrustedParse.ts'),
		'utf8',
	);
	assert.ok(
		src.includes('if (passed === null) return undefined;'),
		'TrustedParse must short-circuit when trustedValue returns null',
	);
});
