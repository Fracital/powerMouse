import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('NavigationHint guards new URL(real) before frame-src check', () => {
	const src = readFileSync(
		new URL('../../src/inject/dom/modules/NavigationHint.ts', import.meta.url),
		'utf8',
	);
	assert.match(
		src,
		/let parsedReal: URL;\s*try \{\s*parsedReal = new URL\(real\);\s*\} catch \{\s*return null;\s*\}/,
	);
});
