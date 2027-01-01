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

describe('src/vdom/VirtualDOM.ts MathML definitionURL, SVG null-proto tables, and *AttributeNS', () => {
	it('adjusts MathML definitionurl -> definitionURL and ignores Object.prototype names in SVG tables', async () => {
		const { VirtualDocument } = await loadVirtualDOM();
		const doc = new VirtualDocument({ url: 'https://example.test/' });
		const host = doc.createElement('div');
		host.innerHTML =
			'<math><csymbol definitionurl="http://math.example/def">f</csymbol></math><svg constructor="x"><tostring/></svg>';

		const math = host.children[0];
		const csymbol = math.firstElementChild;
		assert.equal(csymbol.namespaceURI, 'http://www.w3.org/1998/Math/MathML');
		assert.equal(
			csymbol.getAttribute('definitionURL'),
			'http://math.example/def',
		);
		assert.equal(csymbol.getAttribute('definitionurl'), null);

		const svg = host.children[1];
		assert.equal(svg.getAttribute('constructor'), 'x');
		assert.equal(svg.firstElementChild.localName, 'tostring');
	});

	it('supports setAttributeNS, getAttributeNS, hasAttributeNS, and removeAttributeNS', async () => {
		const { VirtualDocument } = await loadVirtualDOM();
		const doc = new VirtualDocument({ url: 'https://example.test/' });
		const el = doc.createElement('div');

		el.setAttributeNS(null, 'data-k', 'v1');
		assert.equal(el.hasAttributeNS(null, 'data-k'), true);
		assert.equal(el.getAttributeNS(null, 'data-k'), 'v1');
		el.removeAttributeNS(null, 'data-k');
		assert.equal(el.hasAttributeNS(null, 'data-k'), false);
		assert.equal(el.getAttributeNS(null, 'data-k'), null);

		const xlinkNs = 'http://www.w3.org/1999/xlink';
		el.setAttributeNS(xlinkNs, 'xlink:href', '#target');
		assert.equal(el.hasAttributeNS(xlinkNs, 'href'), true);
		assert.equal(el.getAttributeNS(xlinkNs, 'href'), '#target');
		el.removeAttributeNS(xlinkNs, 'href');
		assert.equal(el.hasAttributeNS(xlinkNs, 'href'), false);
		assert.equal(el.getAttributeNS(xlinkNs, 'href'), null);
	});
});
