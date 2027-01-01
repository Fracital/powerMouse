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

describe('src/vdom/VirtualDOM.ts ShadowRoot cloneable and getRootNode', () => {
	test('clones shadow root only when clonable=true and resolves getRootNode composed flag', () => {
		const { doc, body } = makeDoc();

		const hostClonable = doc.createElement('div');
		const srOpen = hostClonable.attachShadow({ mode: 'open', clonable: true });
		const inner = doc.createElement('span');
		inner.textContent = 'shadow-text';
		srOpen.appendChild(inner);
		body.appendChild(hostClonable);

		assert.equal(inner.getRootNode(), srOpen);
		assert.equal(inner.getRootNode({ composed: false }), srOpen);
		assert.equal(inner.getRootNode({ composed: true }), doc);

		const clonedHost = hostClonable.cloneNode(true);
		assert.ok(clonedHost.shadowRoot);
		assert.notEqual(clonedHost.shadowRoot, srOpen);
		assert.equal(clonedHost.shadowRoot.textContent, 'shadow-text');
		assert.notEqual(clonedHost.shadowRoot.firstChild, inner);

		// Non-clonable shadow root is omitted from deep cloneNode.
		const hostNonClonable = doc.createElement('div');
		const srPlain = hostNonClonable.attachShadow({ mode: 'open' });
		srPlain.appendChild(doc.createElement('em'));
		body.appendChild(hostNonClonable);
		const clonedPlain = hostNonClonable.cloneNode(true);
		assert.equal(clonedPlain.shadowRoot, null);
	});

	test('getRootNode on detached subtree returns top ancestor', () => {
		const { doc } = makeDoc();
		const parent = doc.createElement('div');
		const child = doc.createElement('span');
		parent.appendChild(child);

		assert.equal(child.getRootNode(), parent);
		assert.equal(child.getRootNode({ composed: true }), parent);
		assert.equal(child.isConnected, false);
	});
});
