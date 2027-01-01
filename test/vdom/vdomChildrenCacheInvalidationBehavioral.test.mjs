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

describe('src/vdom/VirtualDOM.ts cached children and childElementCount', () => {
	it('caches children array and invalidates on appendChild, insertBefore, and removeChild', async () => {
		const { VirtualDocument } = await loadVirtualDOM();
		const doc = new VirtualDocument({ url: 'https://example.test/' });
		const parent = doc.createElement('div');
		const a = doc.createElement('span');
		const b = doc.createElement('b');
		const c = doc.createElement('em');
		parent.appendChild(doc.createTextNode('txt'));
		parent.appendChild(a);
		parent.appendChild(c);

		const first = parent.children;
		assert.equal(first, parent.children);
		assert.equal(parent.childElementCount, 2);
		assert.deepEqual(
			first.map((el) => el.localName),
			['span', 'em'],
		);

		parent.insertBefore(b, c);
		assert.equal(parent.childElementCount, 3);
		assert.deepEqual(
			parent.children.map((el) => el.localName),
			['span', 'b', 'em'],
		);

		parent.removeChild(a);
		assert.equal(parent.childElementCount, 2);
		assert.deepEqual(
			parent.children.map((el) => el.localName),
			['b', 'em'],
		);

		// DocumentFragment also stays in sync across mutations.
		const frag = doc.createDocumentFragment();
		frag.appendChild(doc.createTextNode('lead'));
		const f1 = doc.createElement('p');
		frag.appendChild(f1);
		assert.equal(frag.childElementCount, 1);
		assert.equal(frag.children[0], f1);
		frag.removeChild(f1);
		assert.equal(frag.childElementCount, 0);
	});
});
