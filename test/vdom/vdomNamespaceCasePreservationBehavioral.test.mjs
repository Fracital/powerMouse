import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadVirtualDOM() {
	const result = await esbuild.build({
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
	return import(
		`data:text/javascript;base64,${Buffer.from(
			result.outputFiles[0].text,
		).toString('base64')}`
	);
}

test('createElementNS preserves localName and attribute name case for non-HTML namespaces', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument();
	const svgNs = 'http://www.w3.org/2000/svg';

	const grad = doc.createElementNS(svgNs, 'linearGradient');
	assert.equal(grad.localName, 'linearGradient');
	assert.equal(grad.tagName, 'linearGradient');

	const svg = doc.createElementNS(svgNs, 'svg');
	svg.setAttribute('viewBox', '0 0 100 100');
	assert.deepEqual(svg.getAttributeNames(), ['viewBox']);
	assert.equal(svg.getAttribute('viewBox'), '0 0 100 100');
	assert.equal(svg.getAttribute('viewbox'), null);
	assert.equal(svg.hasAttribute('viewBox'), true);
	assert.equal(svg.hasAttribute('viewbox'), false);

	// Wrong-case removeAttribute must not remove the camelCase SVG attribute.
	svg.removeAttribute('viewbox');
	assert.equal(svg.hasAttribute('viewBox'), true);
	svg.removeAttribute('viewBox');
	assert.equal(svg.hasAttribute('viewBox'), false);

	// HTML elements keep ASCII-lowercased localName and attribute names.
	const div = doc.createElement('DIV');
	assert.equal(div.localName, 'div');
	assert.equal(div.tagName, 'DIV');
	div.setAttribute('Data-Foo', 'bar');
	assert.equal(div.getAttribute('data-foo'), 'bar');
	assert.equal(div.getAttribute('DATA-FOO'), 'bar');
	assert.deepEqual(div.getAttributeNames(), ['data-foo']);
});
