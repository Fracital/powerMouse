import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
				export { VirtualSVGPathElement } from './src/vdom/mdnWebGlSvg.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(result.outputFiles[0].contents).toString('base64');
	return import(url);
}

test('VirtualSVGPathElement caches parsed d subpaths and invalidates on update or removal', async () => {
	const { VirtualDocument, VirtualSVGPathElement } = await loadModules();
	const doc = new VirtualDocument();
	const path = new VirtualSVGPathElement(doc, 1);

	assert.equal(path.getTotalLength(), 0);
	path.setAttribute('d', 'M 0 0 L 30 40');
	assert.equal(path.getTotalLength(), 50);
	assert.equal(path.getTotalLength(), 50);
	const mid = path.getPointAtLength(25);
	assert.equal(Math.round(mid.x), 15);
	assert.equal(Math.round(mid.y), 20);
	const bb = path.getBBox();
	assert.equal(bb.width, 30);
	assert.equal(bb.height, 40);

	// Updating d invalidates cached subpaths.
	path.setAttribute('d', 'M 0 0 L 100 0');
	assert.equal(path.getTotalLength(), 100);
	assert.equal(path.getBBox().width, 100);

	// Removing d clears cache and returns empty geometry.
	path.removeAttribute('d');
	assert.equal(path.getTotalLength(), 0);
});
