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

describe('src/vdom/VirtualDOM.ts VirtualElement.setAttribute validation and side effects behavioral', () => {
	test('validates attribute names, flushes dirty style on getAttributeNames, and updates baseURI', () => {
		const doc = new VirtualDocument({ url: 'https://example.test/dir/p.html' });
		const el = doc.createElement('div');

		// Non-string names are ignored; invalid XML names throw InvalidCharacterError.
		el.setAttribute(123, 'ignored');
		assert.deepEqual(el.getAttributeNames(), []);
		for (const bad of ['', '1abc', 'a b', 'a=b', 'a>b']) {
			assert.throws(
				() => el.setAttribute(bad, '1'),
				(err) => err?.name === 'InvalidCharacterError',
				`setAttribute(${JSON.stringify(bad)})`,
			);
		}

		// Dirty inline style writes flush before getAttributeNames().
		el.style.setProperty('color', 'green');
		assert.deepEqual(el.getAttributeNames(), ['style']);

		// Lowercases names and keeps id lookup index updated when connected.
		const html = doc.createElement('html');
		const head = doc.createElement('head');
		const base = doc.createElement('base');
		head.appendChild(base);
		head.appendChild(el);
		html.appendChild(head);
		doc.appendChild(html);

		el.setAttribute('ID', 'hero');
		assert.equal(doc.getElementById('hero'), el);
		el.setAttribute('id', 'banner');
		assert.equal(doc.getElementById('hero'), null);
		assert.equal(doc.getElementById('banner'), el);

		// Setting href on a connected <base> automatically marks baseURI dirty.
		base.setAttribute('href', '../cdn/');
		assert.equal(doc.baseURI, 'https://example.test/cdn/');
	});
});
