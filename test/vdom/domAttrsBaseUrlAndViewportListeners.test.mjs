import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('DOMAttributes base href hook and getter guard malformed URLs', () => {
	const src = readFileSync(
		new URL('../../src/inject/dom/modules/DOMAttributes.ts', import.meta.url),
		'utf8',
	);
	assert.match(
		src,
		/let url: URL;\s*try \{\s*url = new URL\(\s*element\.getAttribute\('href'\)!,/,
	);
	assert.match(
		src,
		/try \{\s*return new URL\(raw, documentURL\(\)\.toString\(\)\)\.toString\(\);\s*\} catch \{\s*return raw;\s*\}/,
	);
});

test('ViewportHost dispose guards boundListeners removeEventListener loop', () => {
	const src = readFileSync(
		new URL('../../src/vdom/ViewportHost.ts', import.meta.url),
		'utf8',
	);
	assert.match(
		src,
		/for \(const \{ type, fn, capture, target \} of this\.boundListeners\) \{\s*try \{\s*if \(target === 'doc'\)/,
	);
});
