import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('HTMLInputElement number/range validity checks use Number.isFinite', () => {
	const src = fs.readFileSync('src/vdom/mdnHtmlElements.ts', 'utf8');
	const m = src.match(
		/if \(t === 'number' \|\| t === 'range'\) \{[\s\S]*?\n\t\t\t\}\n\t\t\}/,
	);
	assert.ok(m, 'number/range validity block should exist');
	assert.match(
		m[0],
		/if \(!Number\.isFinite\(num\)\) \{\s*flags\.badInput = true;/,
	);
	assert.match(m[0], /if \(Number\.isFinite\(minVal\) && num < minVal\)/);
	assert.match(m[0], /if \(Number\.isFinite\(maxVal\) && num > maxVal\)/);
	assert.match(m[0], /const base = Number\.isFinite\(minVal\) \? minVal : 0;/);
});
