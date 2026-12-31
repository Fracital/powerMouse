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

describe('src/vdom/VirtualDOM.ts internal hooks with _exposedDocument set', () => {
	test('id, class, base href, title text, and attachShadow use _ownerDocument instead of _exposedDocument', () => {
		const doc = new VirtualDocument({ url: 'https://example.test/start/' });
		const html = doc.createElement('html');
		const head = doc.createElement('head');
		const body = doc.createElement('body');
		html.append(head, body);
		doc.appendChild(html);

		const titleEl = doc.createElement('title');
		const titleText = doc.createTextNode('old');
		titleEl.appendChild(titleText);
		head.appendChild(titleEl);

		const baseEl = doc.createElement('base');
		head.appendChild(baseEl);

		const el = doc.createElement('div');
		body.appendChild(el);

		const titles = [];
		doc._onTitleChange = (t) => titles.push(t);
		doc._exposedDocument = { isExposedWrapper: true };

		// id index update + removal.
		el.setAttribute('id', 'target');
		assert.equal(doc.getElementById('target'), el);
		el.removeAttribute('id');
		assert.equal(doc.getElementById('target'), null);

		// class selector cache invalidation on setAttribute + removeAttribute.
		assert.deepEqual(doc.querySelectorAll('.hit'), []);
		el.setAttribute('class', 'hit');
		assert.deepEqual(doc.querySelectorAll('.hit'), [el]);
		el.removeAttribute('class');
		assert.deepEqual(doc.querySelectorAll('.hit'), []);

		// <base href> dirty marking on setAttribute + removeAttribute.
		baseEl.setAttribute('href', 'https://base.test/sub/');
		assert.equal(doc.baseURI, 'https://base.test/sub/');
		baseEl.removeAttribute('href');
		assert.equal(doc.baseURI, 'https://example.test/start/');

		// <title> text change notification.
		titleText.data = 'new-title';
		assert.deepEqual(titles, ['new-title']);

		// attachShadow uses internal _createShadowRoot.
		const sr = el.attachShadow({ mode: 'open' });
		assert.equal(sr.mode, 'open');
		assert.equal(sr.host, el);
	});
});
