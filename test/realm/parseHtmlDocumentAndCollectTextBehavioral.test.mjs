import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				VirtualDocument,
				parseHTMLDocument,
			} from './src/vdom/VirtualDOM.ts';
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

const { VirtualDocument, parseHTMLDocument } = mod;

describe('src/vdom/VirtualDOM.ts parseHTMLDocument partitioning and text collection behavioral', () => {
	test('parseHTMLDocument partitions omitted head/body and fosters trailing SSR chunks into body', () => {
		const doc = parseHTMLDocument(
			'<html>\n  <title>Demo</title>\n  <meta charset="utf-8">\n  <p>hello</p>\n  <style>.late{}</style>\n</html><div id="chunk">tail</div>tail-text<!--sep-->   ',
			'https://example.test/page',
		);

		assert.equal(doc.documentElement.firstChild, doc.head);
		assert.deepEqual(
			doc.head.childNodes.map((n) => n.localName),
			['title', 'meta'],
		);
		assert.equal(doc.title, 'Demo');

		const bodyTags = doc.body.childNodes
			.filter((n) => n.nodeType === 1)
			.map((n) => n.localName);
		assert.deepEqual(bodyTags, ['p', 'style', 'div']);
		assert.equal(doc.getElementById('chunk')?.textContent, 'tail');
		assert.equal(doc.body.textContent.includes('tail-text'), true);
		// Trailing whitespace-only text after </html> is not fostered into body.
		assert.equal(doc.body.lastChild?.textContent, 'tail-text');
	});

	test('parseHTMLDocument merges head/body attrs when html tag is omitted and fosters trailing whitespace after body', () => {
		const noHtmlDoc = parseHTMLDocument(
			'<head data-h="1"><link rel="icon" href="/a"></head><body class="app"><p>ok</p></body><meta name="after">',
		);
		assert.equal(noHtmlDoc.head.getAttribute('data-h'), '1');
		assert.deepEqual(
			noHtmlDoc.head.childNodes.map((n) => n.localName),
			['link'],
		);
		assert.equal(noHtmlDoc.body.getAttribute('class'), 'app');
		assert.deepEqual(
			noHtmlDoc.body.childNodes
				.filter((n) => n.nodeType === 1)
				.map((n) => n.localName),
			['p', 'meta'],
		);

		const trailingWsDoc = parseHTMLDocument(
			'<html><head></head><body><span>x</span></body>   </html>',
		);
		assert.equal(trailingWsDoc.documentElement.childNodes.length, 2);
		assert.equal(trailingWsDoc.body.lastChild?.textContent, '   ');

		// Multi-child textContent exercises collectTextParts across text, comment, and nested elements.
		const d = new VirtualDocument();
		const box = d.createElement('div');
		box.appendChild(d.createTextNode('a'));
		box.appendChild(d.createComment('ignored'));
		const inner = d.createElement('span');
		inner.appendChild(d.createTextNode('b'));
		inner.appendChild(d.createElement('em')).textContent = 'c';
		box.appendChild(inner);
		assert.equal(box.textContent, 'abc');
	});
});
