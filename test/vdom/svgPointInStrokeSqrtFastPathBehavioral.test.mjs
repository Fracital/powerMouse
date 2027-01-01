import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualSVGPathElement } from './src/vdom/mdnWebGlSvg.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

test('SVGPathElement.isPointInStroke with Math.sqrt preserves exact parity on segments and zero-length subpaths', async () => {
	const { VirtualSVGPathElement } = await loadModule();
	const path = new VirtualSVGPathElement();
	path.setAttribute('d', 'M 10 10 L 50 10 L 50 50');
	path.setAttribute('stroke-width', '4');

	assert.equal(path.isPointInStroke({ x: 30, y: 10 }), true);
	assert.equal(path.isPointInStroke({ x: 30, y: 11.5 }), true);
	assert.equal(path.isPointInStroke({ x: 30, y: 15 }), false);
	assert.equal(path.isPointInStroke({ x: 50, y: 30 }), true);
	assert.equal(path.isPointInStroke({ x: 55, y: 30 }), false);
	assert.equal(path.isPointInStroke({ x: 10, y: 10 }), true);

	// Zero-length segment edge case.
	const dot = new VirtualSVGPathElement();
	dot.setAttribute('d', 'M 20 20 L 20 20');
	dot.setAttribute('stroke-width', '6');
	assert.equal(dot.isPointInStroke({ x: 22, y: 20 }), true);
	assert.equal(dot.isPointInStroke({ x: 25, y: 20 }), false);
});
