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

describe('src/vdom/VirtualDOM.ts base element selection, url/origin setter, and title dedup behavioral', () => {
	test('_findFirstBaseElement skips base tags without href and honors document order', () => {
		const doc = new VirtualDocument({ url: 'https://example.test/start/' });
		const html = doc.createElement('html');
		const head = doc.createElement('head');
		html.appendChild(head);
		doc.appendChild(html);

		const targetOnly = doc.createElement('base');
		targetOnly.setAttribute('target', '_blank');
		const firstHref = doc.createElement('base');
		firstHref.setAttribute('href', 'https://one.test/a/');
		const secondHref = doc.createElement('base');
		secondHref.setAttribute('href', 'https://two.test/b/');

		head.append(targetOnly, firstHref, secondHref);
		assert.equal(doc.baseURI, 'https://one.test/a/');

		// Removing the first <base href> promotes the second <base href>.
		firstHref.remove();
		assert.equal(doc.baseURI, 'https://two.test/b/');

		// Removing the href attribute falls back to the document URL.
		secondHref.removeAttribute('href');
		assert.equal(doc.baseURI, 'https://example.test/start/');
	});

	test('_setUrlAndOrigin updates origin and _notifyTitleMaybeChanged deduplicates and respects dispose', () => {
		const doc = new VirtualDocument({ url: 'about:blank' });
		doc._setUrlAndOrigin('https://a.test/path');
		assert.equal(doc.url, 'https://a.test/path');
		assert.equal(doc.origin, 'https://a.test');

		doc._setUrlAndOrigin('https://b.test/path', 'https://override.test');
		assert.equal(doc.url, 'https://b.test/path');
		assert.equal(doc.origin, 'https://override.test');

		const html = doc.createElement('html');
		const head = doc.createElement('head');
		html.appendChild(head);
		doc.appendChild(html);

		const seen = [];
		doc._onTitleChange = (t) => seen.push(t);
		doc.title = 'First';
		doc.title = '  First  ';
		doc.title = 'Second';
		assert.deepEqual(seen, ['First', 'Second']);

		doc.dispose();
		doc.title = 'Third';
		assert.deepEqual(seen, ['First', 'Second']);
	});
});
