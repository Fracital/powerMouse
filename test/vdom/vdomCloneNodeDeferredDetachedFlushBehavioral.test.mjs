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

describe('src/vdom/VirtualDOM.ts deep cloneNode detached node flush', () => {
	test('clones subtree deeply, resets _inHtmlParseDepth, and flushes pending detached nodes', () => {
		const doc = new VirtualDocument('https://example.com/');
		const html = doc.createElement('html');
		const body = doc.createElement('body');
		html.appendChild(body);
		doc.appendChild(html);

		const root = doc.createElement('section');
		for (let i = 0; i < 40; i++) {
			const card = doc.createElement('div');
			card.setAttribute('class', 'card');
			const title = doc.createElement('h3');
			title.appendChild(doc.createTextNode(`item-${i}`));
			card.appendChild(title);
			root.appendChild(card);
		}
		body.appendChild(root);

		const cloned = root.cloneNode(true);
		assert.equal(doc._inHtmlParseDepth, 0);
		assert.equal(doc.detachedStrongFallback.size, 0);
		assert.equal(cloned.childNodes.length, 40);
		assert.equal(
			cloned.firstElementChild.firstElementChild.textContent,
			'item-0',
		);
		assert.notEqual(cloned.firstElementChild, root.firstElementChild);

		// Appending the cloned subtree promotes its nodes back into nodesById cleanly.
		body.appendChild(cloned);
		assert.equal(doc.nodesById.get(cloned.nodeId), cloned);
		assert.equal(body.querySelectorAll('.card').length, 80);
	});
});
