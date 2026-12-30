import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('devtools domCss declaration and computed style maps use Object.create(null)', () => {
	const src = readFileSync('src/devtools/domains/domCss.ts', 'utf8');
	assert.match(
		src,
		/function parseDeclarations\(cssText: string\): Record<string, string> \{\s*const out: Record<string, string> = Object\.create\(null\);/,
	);
	assert.match(
		src,
		/const merged: Record<string, string> = Object\.create\(null\);/,
	);
});
