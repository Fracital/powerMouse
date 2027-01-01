import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
				export { VirtualNamedNodeMap } from './src/vdom/mdnDomCore.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('VirtualNamedNodeMap.getNamedItem preserves case on non-HTML elements', async () => {
	const { VirtualDocument, VirtualNamedNodeMap } = await loadModules();
	const doc = new VirtualDocument();

	const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
	svg.setAttribute('viewBox', '0 0 100 100');
	const svgMap = new VirtualNamedNodeMap(svg);
	assert.equal(svgMap.getNamedItem('viewBox')?.value, '0 0 100 100');
	assert.equal(svgMap.getNamedItem('viewbox'), null);

	const div = doc.createElement('div');
	div.setAttribute('DATA-TEST', 'ok');
	const htmlMap = new VirtualNamedNodeMap(div);
	assert.equal(htmlMap.getNamedItem('data-test')?.value, 'ok');
	assert.equal(htmlMap.getNamedItem('DATA-TEST')?.value, 'ok');
});
