import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

let harnessId = 0;

async function loadVirtualDOM() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { VirtualDocument } from './src/vdom/VirtualDOM.ts';`,
			resolveDir: path.resolve('.'),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const encoded = Buffer.from(result.outputFiles[0].text, 'utf8').toString(
		'base64',
	);
	return import(`data:text/javascript;base64,${encoded}#${++harnessId}`);
}

test('selector scoping: querySelector excludes self, matches/closest include self, and :scope restricts depth', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument('https://example.test/');
	const root = doc.createElement('div');
	root.setAttribute('class', 'box');
	const child = doc.createElement('span');
	child.setAttribute('class', 'inner');
	const nestedWrap = doc.createElement('section');
	const deepChild = doc.createElement('span');
	deepChild.setAttribute('class', 'deep');
	nestedWrap.appendChild(deepChild);
	root.appendChild(child);
	root.appendChild(nestedWrap);

	// querySelector excludes self.
	assert.equal(root.querySelector('.box'), null);
	assert.equal(root.querySelector('.inner'), child);
	assert.equal(root.querySelectorAll('.box').length, 0);

	// matches and closest include self.
	assert.equal(root.matches('.box'), true);
	assert.equal(root.closest('.box'), root);
	assert.equal(deepChild.closest('.box'), root);
	assert.equal(deepChild.closest('.missing'), null);

	// :scope > span matches only direct child.
	assert.deepEqual(root.querySelectorAll(':scope > span'), [child]);
	assert.equal(root.querySelectorAll('span').length, 2);
});

test('invalid selectors throw SyntaxError across querySelector, querySelectorAll, matches, and closest', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument('https://example.test/');
	const el = doc.createElement('div');

	const invalid = ['[[[bad', '', 'div >', ':invalid-pseudo-xyz'];
	for (const sel of invalid) {
		assert.throws(
			() => el.querySelector(sel),
			(err) => err.name === 'SyntaxError',
			`querySelector(${JSON.stringify(sel)})`,
		);
		assert.throws(
			() => el.querySelectorAll(sel),
			(err) => err.name === 'SyntaxError',
			`querySelectorAll(${JSON.stringify(sel)})`,
		);
		assert.throws(
			() => el.matches(sel),
			(err) => err.name === 'SyntaxError',
			`matches(${JSON.stringify(sel)})`,
		);
		assert.throws(
			() => el.closest(sel),
			(err) => err.name === 'SyntaxError',
			`closest(${JSON.stringify(sel)})`,
		);
	}
});
