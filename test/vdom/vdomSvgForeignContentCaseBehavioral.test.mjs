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

describe('src/vdom/VirtualDOM.ts HTML parser foreign-content SVG adjustment', () => {
	it('adjusts SVG tag and attribute casing while switching back to XHTML inside foreignObject', async () => {
		const { VirtualDocument } = await loadVirtualDOM();
		const doc = new VirtualDocument({ url: 'https://example.test/' });
		const host = doc.createElement('div');
		host.innerHTML =
			'<svg viewBox="0 0 10 10" preserveAspectRatio="none"><linearGradient id="g"/><clipPath id="c"/><foreignObject><div data-ok="1"></div></foreignObject></svg>';

		const svg = host.firstElementChild;
		assert.equal(svg.namespaceURI, 'http://www.w3.org/2000/svg');
		assert.equal(svg.getAttribute('viewBox'), '0 0 10 10');
		assert.equal(svg.getAttribute('viewbox'), null);
		assert.equal(svg.getAttribute('preserveAspectRatio'), 'none');

		const grad = svg.children[0];
		assert.equal(grad.namespaceURI, 'http://www.w3.org/2000/svg');
		assert.equal(grad.localName, 'linearGradient');
		assert.equal(grad.tagName, 'linearGradient');

		const clip = svg.children[1];
		assert.equal(clip.localName, 'clipPath');

		const fo = svg.children[2];
		assert.equal(fo.localName, 'foreignObject');
		const innerDiv = fo.firstElementChild;
		assert.equal(innerDiv.namespaceURI, 'http://www.w3.org/1999/xhtml');
		assert.equal(innerDiv.getAttribute('data-ok'), '1');
	});
});
