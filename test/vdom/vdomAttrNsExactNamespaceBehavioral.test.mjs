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

describe('src/vdom/VirtualDOM.ts exact namespace matching for *AttributeNS', () => {
	it('matches exact (namespaceURI, localName) pairs on get/has/removeAttributeNS', async () => {
		const { VirtualDocument } = await loadVirtualDOM();
		const doc = new VirtualDocument({ url: 'https://example.test/' });
		const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
		const xlink = 'http://www.w3.org/1999/xlink';
		const other = 'http://other.example';

		svg.setAttributeNS(xlink, 'xlink:href', '#a');
		assert.equal(svg.getAttributeNS(xlink, 'href'), '#a');
		assert.equal(svg.hasAttributeNS(xlink, 'href'), true);
		assert.equal(svg.getAttributeNS(other, 'href'), null);
		assert.equal(svg.hasAttributeNS(other, 'href'), false);
		assert.equal(svg.getAttributeNS(null, 'href'), null);

		svg.removeAttributeNS(other, 'href');
		assert.equal(svg.getAttributeNS(xlink, 'href'), '#a');

		svg.removeAttributeNS(xlink, 'href');
		assert.equal(svg.getAttributeNS(xlink, 'href'), null);
		assert.equal(svg.hasAttributeNS(xlink, 'href'), false);

		svg.setAttributeNS(null, 'data-x', '1');
		assert.equal(svg.getAttributeNS(null, 'data-x'), '1');
		assert.equal(svg.getAttributeNS(other, 'data-x'), null);
		assert.equal(svg.hasAttributeNS(other, 'data-x'), false);
	});
});
