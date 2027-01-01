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

test('VirtualDocument enforces pre-insertion validity checks for element, text, and comment children', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument();

	// Comment node on Document is allowed.
	const comment = doc.createComment('top-level comment');
	doc.appendChild(comment);
	assert.equal(doc.firstChild, comment);

	// Text node directly on Document throws HierarchyRequestError.
	const text = doc.createTextNode('bad');
	assert.throws(
		() => doc.appendChild(text),
		(err) => err?.name === 'HierarchyRequestError',
	);

	// First element child succeeds; re-appending the same element succeeds; second element throws.
	const html = doc.createElement('html');
	doc.appendChild(html);
	doc.appendChild(html);
	const second = doc.createElement('div');
	assert.throws(
		() => doc.appendChild(second),
		(err) => err?.name === 'HierarchyRequestError',
	);
});
