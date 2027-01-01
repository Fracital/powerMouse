import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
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

const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const { VirtualDocument } = mod;

function makeDoc() {
	const doc = new VirtualDocument('https://example.com/');
	const html = doc.createElement('html');
	const body = doc.createElement('body');
	html.appendChild(body);
	doc.appendChild(html);
	return { doc, body };
}

describe('src/vdom/VirtualDOM.ts classList DOMTokenList edges', () => {
	test('supports indexed access, item(), value, replace(), remove(), and iteration', () => {
		const { doc, body } = makeDoc();
		const el = doc.createElement('div');
		body.appendChild(el);

		el.classList.add('alpha', 'beta', 'alpha');
		assert.equal(el.classList.length, 2);
		assert.equal(el.classList[0], 'alpha');
		assert.equal(el.classList[1], 'beta');
		assert.equal(el.classList[2], undefined);
		assert.equal(el.classList.item(0), 'alpha');
		assert.equal(el.classList.item(99), null);
		assert.equal(el.classList.value, 'alpha beta');
		assert.deepEqual([...el.classList], ['alpha', 'beta']);

		assert.equal(el.classList.replace('missing', 'gamma'), false);
		assert.equal(el.classList.replace('alpha', 'beta'), true);
		assert.deepEqual([...el.classList], ['beta']);

		el.classList.value = '  one   two\tthree  ';
		assert.deepEqual([...el.classList], ['one', 'two', 'three']);
		assert.equal(el.classList.contains('two'), true);

		el.classList.remove('two', 'missing');
		assert.deepEqual([...el.classList], ['one', 'three']);

		el.classList.value = '';
		assert.equal(el.classList.length, 0);
		assert.equal(el.classList.contains(''), false);
	});
});
