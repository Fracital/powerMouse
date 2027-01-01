import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import esbuild from 'esbuild';

async function loadVirtualDOM() {
	const entry = path.resolve('src/vdom/VirtualDOM.ts');
	const res = await esbuild.build({
		stdin: {
			contents: `export { VirtualDocument } from ${JSON.stringify(entry)};`,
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

describe('src/vdom/VirtualDOM.ts splitText() and normalize()', () => {
	it('splits connected and detached text nodes and throws IndexSizeError out of bounds', async () => {
		const { VirtualDocument } = await loadVirtualDOM();
		const doc = new VirtualDocument({ url: 'https://example.test/' });
		const div = doc.createElement('div');
		const text = doc.createTextNode('hello world');
		div.appendChild(text);

		const tail = text.splitText(6);
		assert.equal(text.data, 'hello ');
		assert.equal(tail.data, 'world');
		assert.equal(div.childNodes.length, 2);
		assert.equal(div.childNodes[0], text);
		assert.equal(div.childNodes[1], tail);

		// Detached splitText returns new sibling without throwing.
		const detached = doc.createTextNode('abcdef');
		const detachedTail = detached.splitText(2);
		assert.equal(detached.data, 'ab');
		assert.equal(detachedTail.data, 'cdef');
		assert.equal(detachedTail.parentNode, null);

		assert.throws(
			() => text.splitText(99),
			(err) => err.name === 'IndexSizeError',
		);
		assert.throws(
			() => text.splitText(-1),
			(err) => err.name === 'IndexSizeError',
		);
	});

	it('merges adjacent text nodes and removes empty ones recursively in normalize()', async () => {
		const { VirtualDocument } = await loadVirtualDOM();
		const doc = new VirtualDocument({ url: 'https://example.test/' });
		const root = doc.createElement('div');
		root.appendChild(doc.createTextNode(''));
		root.appendChild(doc.createTextNode('a'));
		root.appendChild(doc.createTextNode('b'));
		root.appendChild(doc.createTextNode(''));
		const span = doc.createElement('span');
		span.appendChild(doc.createTextNode('x'));
		span.appendChild(doc.createTextNode('y'));
		root.appendChild(span);
		root.appendChild(doc.createTextNode('c'));
		root.appendChild(doc.createTextNode('d'));

		root.normalize();
		assert.equal(root.childNodes.length, 3);
		assert.equal(root.childNodes[0].data, 'ab');
		assert.equal(root.childNodes[1], span);
		assert.equal(span.childNodes.length, 1);
		assert.equal(span.childNodes[0].data, 'xy');
		assert.equal(root.childNodes[2].data, 'cd');
	});
});
