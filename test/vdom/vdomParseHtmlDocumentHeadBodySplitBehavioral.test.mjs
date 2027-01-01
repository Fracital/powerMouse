import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import esbuild from 'esbuild';

async function loadVirtualDOM() {
	const entry = path.resolve('src/vdom/VirtualDOM.ts');
	const res = await esbuild.build({
		stdin: {
			contents: `export { parseHTMLDocument } from ${JSON.stringify(entry)};`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = res.outputFiles[0].text;
	const b64 = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

describe('src/vdom/VirtualDOM.ts parseHTMLDocument head/body splitting', () => {
	it('partitions omitted head/body inside <html> using hoisted metadata tags', async () => {
		const { parseHTMLDocument } = await loadVirtualDOM();
		const doc = parseHTMLDocument(
			'<html><title>Test</title><meta charset="utf-8"><style>.a{}</style><p>Hello</p><link rel="stylesheet" href="/late.css"></html>',
			'https://example.test/',
		);

		assert.deepEqual(
			doc.head.children.map((el) => el.localName),
			['title', 'meta', 'style'],
		);
		assert.deepEqual(
			doc.body.children.map((el) => el.localName),
			['p', 'link'],
		);
	});

	it('partitions omitted <html> wrapper and merges explicit <head>/<body> children', async () => {
		const { parseHTMLDocument } = await loadVirtualDOM();
		const doc1 = parseHTMLDocument(
			'<base href="https://example.test/"><meta name="viewport" content="width=device-width"><div>Main</div><title>BodyTitle</title>',
			'https://example.test/',
		);

		assert.deepEqual(
			doc1.head.children.map((el) => el.localName),
			['base', 'meta'],
		);
		assert.deepEqual(
			doc1.body.children.map((el) => el.localName),
			['div', 'title'],
		);

		const doc2 = parseHTMLDocument(
			'<head data-h="1"><title>Hi</title></head><body class="b"><span>ok</span></body>',
			'https://example.test/',
		);
		assert.equal(doc2.head.getAttribute('data-h'), '1');
		assert.equal(doc2.body.getAttribute('class'), 'b');
		assert.deepEqual(
			doc2.body.children.map((el) => el.localName),
			['span'],
		);
	});
});
