import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	entryPoints: ['src/vdom/VirtualDOM.ts'],
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
	logLevel: 'silent',
});
const { VirtualDocument } = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

test('VirtualTokenList treats only WHATWG ASCII whitespace as token separators', () => {
	const doc = new VirtualDocument();
	const el = doc.createElement('div');

	// Non-breaking space (U+00A0) is part of the token, not a separator.
	el.setAttribute('class', 'a\u00a0b');
	assert.equal(el.classList.length, 1);
	assert.deepEqual([...el.classList], ['a\u00a0b']);
	assert.equal(el.classList.contains('a\u00a0b'), true);
	assert.equal(el.classList.contains('a'), false);
	el.classList.add('x\u00a0y');
	assert.equal(el.classList.contains('x\u00a0y'), true);

	// Vertical tab (U+000B) is also part of the token, not a separator.
	el.setAttribute('class', 'c\x0bd');
	assert.equal(el.classList.length, 1);
	assert.equal(el.classList.contains('c\x0bd'), true);
	el.classList.add('p\x0bq');
	assert.equal(el.classList.contains('p\x0bq'), true);

	// Standard ASCII whitespace (\t, \n, \f, \r, space) splits tokens.
	el.setAttribute('class', 't1\tt2\nt3\ft4\rt5 t6');
	assert.equal(el.classList.length, 6);
	assert.deepEqual([...el.classList], ['t1', 't2', 't3', 't4', 't5', 't6']);
});
