import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadVdom() {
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
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { VirtualDocument } = await loadVdom();

describe('form.elements memoization and version-cached collection', () => {
	test('memoizes collection instance and invalidates on append, remove, id, and form attribute changes', () => {
		const doc = new VirtualDocument();
		const html = doc.createElement('html');
		const body = doc.createElement('body');
		html.appendChild(body);
		doc.appendChild(html);

		const form = doc.createElement('form');
		form.id = 'f1';
		const i1 = doc.createElement('input');
		i1.setAttribute('name', 'a');
		const imgInput = doc.createElement('input');
		imgInput.setAttribute('type', 'image');
		form.appendChild(i1);
		form.appendChild(imgInput);
		body.appendChild(form);

		const elements = form.elements;
		assert.equal(form.elements, elements);
		assert.equal(elements.length, 1);
		assert.equal(elements[0], i1);

		// External control linked via form="f1" invalidates cache
		const ext = doc.createElement('input');
		ext.setAttribute('form', 'f1');
		body.appendChild(ext);
		assert.equal(elements.length, 2);
		assert.equal(elements[1], ext);

		// Changing form attribute detaches ext immediately
		ext.setAttribute('form', 'other');
		assert.equal(elements.length, 1);

		// Re-attaching via form.id change invalidates cache
		form.id = 'other';
		assert.equal(elements.length, 2);

		// Removing child invalidates cache
		form.removeChild(i1);
		assert.equal(elements.length, 1);
		assert.equal(elements[0], ext);
	});
});
