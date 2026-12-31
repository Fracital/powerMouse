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

describe('src/vdom/VirtualDOM.ts VirtualDocument baseURI and _onTitleChange behavioral', () => {
	test('resolves baseURI from first <base href>, falls back on invalid href, and updates URL/origin', () => {
		const doc = new VirtualDocument({
			url: 'https://example.test/dir/page.html',
		});
		assert.equal(doc.baseURI, 'https://example.test/dir/page.html');
		assert.equal(doc.origin, 'https://example.test');

		const html = doc.createElement('html');
		const head = doc.createElement('head');
		const base1 = doc.createElement('base');
		base1.setAttribute('href', '../assets/');
		const base2 = doc.createElement('base');
		base2.setAttribute('href', 'https://other.test/ignored/');
		head.appendChild(base1);
		head.appendChild(base2);
		html.appendChild(head);
		doc.appendChild(html);

		doc._markBaseElementDirty();
		assert.equal(doc.baseURI, 'https://example.test/assets/');

		// Removing the first <base> falls through to the second on recompute.
		head.removeChild(base1);
		doc._markBaseElementDirty();
		assert.equal(doc.baseURI, 'https://other.test/ignored/');

		// Invalid <base href> on about:blank falls back to document URL.
		doc._setUrlAndOrigin('about:blank');
		base2.setAttribute('href', 'not a valid url');
		doc._markBaseElementDirty();
		assert.equal(doc.baseURI, 'about:blank');

		doc._setUrlAndOrigin('https://new.test/x', 'https://override.test');
		assert.equal(doc.url, 'https://new.test/x');
		assert.equal(doc.origin, 'https://override.test');
	});

	test('emits _onTitleChange only when trimmed title actually changes', () => {
		const doc = new VirtualDocument();
		const html = doc.createElement('html');
		const head = doc.createElement('head');
		html.appendChild(head);
		doc.appendChild(html);

		const seen = [];
		doc._onTitleChange = (t) => seen.push(t);

		doc.title = '  First  ';
		doc.title = 'First';
		doc.title = 'Second';
		assert.deepEqual(seen, ['First', 'Second']);
	});
});
