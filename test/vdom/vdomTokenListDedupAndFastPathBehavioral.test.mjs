import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadVirtualDOM() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(
			result.outputFiles[0].text,
		).toString('base64')}`
	);
}

test('VirtualDOMTokenList deduplicates tokens and handles single-token fast paths', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument();
	const el = doc.createElement('div');

	// ASCII duplicates collapse to an ordered set.
	el.classList.value = '  foo\t\nbar  foo  ';
	assert.equal(el.classList.length, 2);
	assert.deepEqual([...el.classList], ['foo', 'bar']);

	// NBSP is not WHATWG ASCII whitespace so it remains part of the token.
	el.classList.value = '\u00a0alpha\u00a0beta\u00a0alpha\u00a0';
	assert.equal(el.classList.length, 1);
	assert.deepEqual(
		[...el.classList],
		['\u00a0alpha\u00a0beta\u00a0alpha\u00a0'],
	);

	// Single-token add/remove/toggle fast paths.
	el.classList.value = 'a b c';
	el.classList.add('b');
	assert.equal(el.className, 'a b c');
	el.classList.add('d');
	assert.equal(el.classList.contains('d'), true);
	el.classList.remove('missing');
	assert.equal(el.classList.length, 4);
	el.classList.remove('b');
	assert.equal(el.classList.contains('b'), false);
	assert.equal(el.classList.toggle('b'), true);
	assert.equal(el.classList.contains('b'), true);
	assert.equal(el.classList.toggle('b'), false);
	assert.equal(el.classList.contains('b'), false);
	assert.equal(el.classList.toggle('c', true), true);
	assert.equal(el.classList.toggle('missing', false), false);
});
