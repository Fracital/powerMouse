import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = process.cwd();

async function loadVdom() {
	const entry = path.join(ROOT, 'src/vdom/VirtualDOM.ts');
	const result = await esbuild.build({
		stdin: {
			contents: `export { VirtualDocument } from ${JSON.stringify(entry)};`,
			resolveDir: ROOT,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'es2022',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(dataUrl);
}

test('querySelector, getElementsByTagName, and matches preserve exact HTML and camelCase SVG tag matching with length guard', async () => {
	const { VirtualDocument } = await loadVdom();
	const doc = new VirtualDocument('https://example.test/');
	const html = doc.createElement('html');
	const body = doc.createElement('body');
	html.appendChild(body);
	doc.appendChild(html);
	const svgNS = 'http://www.w3.org/2000/svg';

	const svg = doc.createElementNS(svgNS, 'svg');
	const defs = doc.createElementNS(svgNS, 'defs');
	const grad = doc.createElementNS(svgNS, 'linearGradient');
	const fo = doc.createElementNS(svgNS, 'foreignObject');
	const div = doc.createElement('div');
	const span = doc.createElement('span');

	defs.appendChild(grad);
	svg.appendChild(defs);
	svg.appendChild(fo);
	div.appendChild(span);
	doc.body.appendChild(svg);
	doc.body.appendChild(div);

	// Simple-tag querySelector fast path
	assert.equal(doc.querySelector('linearGradient'), grad);
	assert.equal(doc.querySelector('lineargradient'), grad);
	assert.equal(doc.querySelector('foreignObject'), fo);
	assert.equal(doc.querySelector('foreignobject'), fo);
	assert.equal(doc.querySelector('span'), span);
	assert.equal(doc.querySelector('SPAN'), span);
	assert.equal(doc.querySelector('nonexistent'), null);

	// getElementsByTagNameIn DFS path
	assert.equal(doc.getElementsByTagName('linearGradient').length, 1);
	assert.equal(doc.getElementsByTagName('lineargradient').length, 1);
	assert.equal(doc.getElementsByTagName('foreignObject').length, 1);
	assert.equal(doc.getElementsByTagName('foreignobject').length, 1);
	assert.equal(doc.getElementsByTagName('span').length, 1);
	assert.equal(doc.getElementsByTagName('nonexistent').length, 0);

	// SelectorEngine matches path (compound + descendant)
	assert.equal(grad.matches('linearGradient'), true);
	assert.equal(grad.matches('lineargradient'), true);
	assert.equal(grad.matches('defs > linearGradient'), true);
	assert.equal(grad.matches('defs > lineargradient'), true);
	assert.equal(fo.matches('foreignObject'), true);
	assert.equal(fo.matches('foreignobject'), true);
	assert.equal(grad.matches('div'), false);
	assert.equal(grad.matches('linearGradientX'), false);
	assert.equal(span.matches('span'), true);
	assert.equal(span.matches('section'), false);
});
