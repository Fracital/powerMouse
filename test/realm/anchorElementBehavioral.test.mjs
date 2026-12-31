import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
			export { createHtmlElementForTag } from './src/vdom/mdnHtmlElements.ts';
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

const { VirtualDocument, createHtmlElementForTag } = mod;

describe('src/vdom/mdnHtmlElements.ts VirtualHTMLAnchorElement behavioral', () => {
	test('decomposes and mutates href URL components cleanly', () => {
		const doc = new VirtualDocument();
		const a = createHtmlElementForTag(doc, 'a');

		assert.equal(a.href, '');
		assert.equal(a.origin, '');
		assert.equal(a.pathname, '');

		a.href = 'https://user:pass@example.test:8443/docs?a=1#top';
		assert.equal(a.protocol, 'https:');
		assert.equal(a.username, 'user');
		assert.equal(a.password, 'pass');
		assert.equal(a.hostname, 'example.test');
		assert.equal(a.port, '8443');
		assert.equal(a.host, 'example.test:8443');
		assert.equal(a.origin, 'https://example.test:8443');
		assert.equal(a.pathname, '/docs');
		assert.equal(a.search, '?a=1');
		assert.equal(a.hash, '#top');

		a.pathname = '/guide';
		a.search = '?b=2';
		a.hash = '#end';
		a.port = '9000';
		a.hostname = 'sub.example.test';
		assert.equal(
			a.href,
			'https://user:pass@sub.example.test:9000/guide?b=2#end',
		);

		a.target = '_blank';
		a.download = 'guide.html';
		a.rel = 'noopener noreferrer';
		a.referrerPolicy = 'no-referrer';
		assert.equal(a.target, '_blank');
		assert.equal(a.download, 'guide.html');
		assert.equal(a.relList.contains('noopener'), true);
		assert.equal(a.relList.contains('noreferrer'), true);
		assert.equal(a.referrerPolicy, 'no-referrer');
	});
});
