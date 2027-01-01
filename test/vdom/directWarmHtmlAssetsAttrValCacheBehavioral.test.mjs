import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('direct warmHtmlAssets caches attrVal RegExp in module-level Map with exact parsing parity', () => {
	const src = fs.readFileSync('src/direct/index.ts', 'utf8');
	assert.match(
		src,
		/const WARM_ATTR_VAL_RE_CACHE = new Map<string, RegExp>\(\);/,
	);
	assert.match(
		src,
		/function warmAttrVal\(attrs: string, name: string\): string \| null \{/,
	);
	assert.match(src, /const attrVal = warmAttrVal;/);
	const bodyMatch = src.match(
		/function warmAttrVal\(attrs: string, name: string\): string \| null \{[\s\S]*?\n\}/,
	);
	assert.ok(bodyMatch, 'expected warmAttrVal definition');

	let compiles = 0;
	const CountingRegExp = function (pattern, flags) {
		compiles++;
		return new RegExp(pattern, flags);
	};
	const body = bodyMatch[0].replace(
		'function warmAttrVal(attrs: string, name: string): string | null',
		'function warmAttrVal(attrs, name)',
	);
	const warmAttrVal = new Function(
		'WARM_ATTR_VAL_RE_CACHE',
		'RegExp',
		`${body}\nreturn warmAttrVal;`,
	)(new Map(), CountingRegExp);

	assert.equal(warmAttrVal(' type="module" src="/app.js"', 'src'), '/app.js');
	assert.equal(
		warmAttrVal(" rel='stylesheet' href='  /a.css '", 'href'),
		'/a.css',
	);
	assert.equal(warmAttrVal(' src=/img.png alt=x', 'src'), '/img.png');
	assert.equal(warmAttrVal(' TYPE=MODULE src="/m.js"', 'type'), 'MODULE');
	assert.equal(warmAttrVal(' class="none"', 'src'), null);
	// Same attr name hit cached RegExp with zero recompilations.
	assert.equal(compiles, 3);
	assert.equal(warmAttrVal('src="/second.js"', 'src'), '/second.js');
	assert.equal(compiles, 3);
});
