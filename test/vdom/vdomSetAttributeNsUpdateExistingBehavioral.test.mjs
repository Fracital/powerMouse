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

describe('src/vdom/VirtualDOM.ts setAttributeNS updates existing (namespaceURI, localName)', () => {
	it('updates the existing entry when called with a different prefix for the same namespace and localName', async () => {
		const { VirtualDocument } = await loadVirtualDOM();
		const doc = new VirtualDocument({ url: 'https://example.test/' });
		const el = doc.createElement('div');
		const ns1 = 'http://ns1.example';
		const ns2 = 'http://ns2.example';

		el.setAttributeNS(ns1, 'a:x', 'v1');
		el.setAttributeNS(ns2, 'b:x', 'v2');
		el.setAttributeNS(ns1, 'c:x', 'v1-updated');

		assert.equal(el.getAttributeNS(ns1, 'x'), 'v1-updated');
		assert.equal(el.getAttributeNS(ns2, 'x'), 'v2');
		assert.equal(el.attrs.size, 2);

		el.removeAttributeNS(ns1, 'x');
		assert.equal(el.getAttributeNS(ns1, 'x'), null);
		assert.equal(el.hasAttributeNS(ns1, 'x'), false);
		assert.equal(el.getAttributeNS(ns2, 'x'), 'v2');
		assert.equal(el.attrs.size, 1);
	});
});
