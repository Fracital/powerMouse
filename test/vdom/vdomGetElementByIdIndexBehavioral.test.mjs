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

describe('src/vdom/VirtualDOM.ts getElementById index behavioral', () => {
	test('handles duplicate IDs in tree order, re-insertion, removeAttribute fallback, subtree attach/detach, and empty ID', () => {
		const doc = new VirtualDocument();
		const html = doc.createElement('html');
		const body = doc.createElement('body');
		html.appendChild(body);
		doc.appendChild(html);

		assert.equal(doc.getElementById(''), null);
		assert.equal(doc.getElementById('missing'), null);

		const first = doc.createElement('div');
		first.setAttribute('id', 'dup');
		const second = doc.createElement('span');
		second.setAttribute('id', 'dup');
		body.appendChild(first);
		body.appendChild(second);

		assert.equal(doc.getElementById('dup'), first);

		body.removeChild(first);
		assert.equal(doc.getElementById('dup'), second);

		body.insertBefore(first, second);
		assert.equal(doc.getElementById('dup'), first);

		first.removeAttribute('id');
		assert.equal(doc.getElementById('dup'), second);

		const wrap = doc.createElement('section');
		const nested = doc.createElement('p');
		nested.setAttribute('id', 'deep');
		wrap.appendChild(nested);
		assert.equal(doc.getElementById('deep'), null);

		body.appendChild(wrap);
		assert.equal(doc.getElementById('deep'), nested);

		body.removeChild(wrap);
		assert.equal(doc.getElementById('deep'), null);
	});
});
