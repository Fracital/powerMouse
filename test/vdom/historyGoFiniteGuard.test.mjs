import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('History.prototype.go treats non-finite deltas as reload', () => {
	const src = fs.readFileSync('src/inject/dom/modules/History.ts', 'utf8');
	assert.match(
		src,
		/const delta = args\.length \? Number\(args\[0\]\) : 0;\s*if \(delta === 0 \|\| !Number\.isFinite\(delta\)\) \{/,
	);
});
