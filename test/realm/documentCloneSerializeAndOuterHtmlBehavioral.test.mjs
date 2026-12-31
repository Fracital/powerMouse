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

describe('src/vdom/VirtualDOM.ts VirtualDocument clone/serialize and outerHTML behavioral', () => {
	test('parseHTML replaces existing tree, serialize round-trips, and cloneNode respects deep', () => {
		const doc = new VirtualDocument({ url: 'https://example.test/doc' });
		doc.parseHTML('<html><body><p id="a" class="x y">one</p></body></html>');
		assert.equal(doc.getElementById(''), null);
		assert.equal(doc.getElementById('a')?.textContent, 'one');
		assert.equal(doc.getElementsByClassName('y x').length, 1);
		assert.equal(doc.getElementsByTagName('p').length, 1);

		const shallow = doc.cloneNode(false);
		assert.equal(shallow.url, 'https://example.test/doc');
		assert.equal(shallow.documentElement, null);

		const deep = doc.cloneNode(true);
		assert.equal(deep.url, 'https://example.test/doc');
		assert.equal(deep.serialize(), doc.serialize());
		assert.notEqual(deep.getElementById('a'), doc.getElementById('a'));

		doc.parseHTML('<html><body><span>replaced</span></body></html>');
		assert.equal(doc.getElementById('a'), null);
		assert.equal(doc.body?.textContent, 'replaced');
	});

	test('outerHTML setter switches back to HTML namespace inside SVG foreignObject', () => {
		const doc = new VirtualDocument();
		const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
		const fo = doc.createElementNS(
			'http://www.w3.org/2000/svg',
			'foreignObject',
		);
		const placeholder = doc.createElement('div');
		fo.appendChild(placeholder);
		svg.appendChild(fo);
		doc.appendChild(svg);

		placeholder.outerHTML = '<section id="html-in-svg">ok</section>';
		const replaced = fo.firstChild;
		assert.ok(replaced);
		assert.equal(replaced.localName, 'section');
		assert.equal(replaced.namespaceURI, 'http://www.w3.org/1999/xhtml');
		assert.equal(replaced.id, 'html-in-svg');
	});
});
