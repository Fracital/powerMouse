import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('vdomWorker geometry cache and ShadowFrame screen meta guard non-finite numbers', () => {
	const vw = fs.readFileSync('src/vdom/vdomWorker.ts', 'utf8');
	assert.doesNotMatch(vw, /const width = Number\(item\.width\) \|\| 0;/);
	assert.match(vw, /const finiteOrZero = \(v: unknown\): number => \{/);

	const sf = fs.readFileSync('src/vdom/ShadowFrame.ts', 'utf8');
	assert.doesNotMatch(sf, /width: Number\(scr\.width\) \|\| 0,/);
	assert.match(
		sf,
		/const finiteOr = \(v: unknown, fallback = 0\): number => \{/,
	);
});
