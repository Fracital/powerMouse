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

test(':first-child, :nth-child, and :nth-child(An+B of S) stay consistent across DOM and class mutations', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument();
	const ul = doc.createElement('ul');
	const l1 = doc.createElement('li');
	const l2 = doc.createElement('li');
	const l3 = doc.createElement('li');
	l1.id = 'l1';
	l2.id = 'l2';
	l3.id = 'l3';
	ul.appendChild(l1);
	ul.appendChild(l2);
	ul.appendChild(l3);

	assert.equal(l1.matches(':first-child'), true);
	assert.equal(l2.matches(':nth-child(2)'), true);

	// Prepending a new node shifts :first-child and :nth-child(2).
	const l0 = doc.createElement('li');
	l0.id = 'l0';
	ul.insertBefore(l0, l1);
	assert.equal(l0.matches(':first-child'), true);
	assert.equal(l1.matches(':first-child'), false);
	assert.equal(l1.matches(':nth-child(2)'), true);

	// Removing the prepended node restores original indices.
	ul.removeChild(l0);
	assert.equal(l1.matches(':first-child'), true);
	assert.equal(l2.matches(':nth-child(2)'), true);

	// :nth-child(2 of .sel) updates across classList.add and classList.remove.
	l1.classList.add('sel');
	l2.classList.add('sel');
	assert.equal(ul.querySelector('li:nth-child(2 of .sel)')?.id, 'l2');

	l1.classList.remove('sel');
	l3.classList.add('sel');
	assert.equal(ul.querySelector('li:nth-child(2 of .sel)')?.id, 'l3');

	l1.classList.add('sel');
	assert.equal(ul.querySelector('li:nth-child(2 of .sel)')?.id, 'l2');
});
