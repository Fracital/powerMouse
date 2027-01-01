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

test('SVGPathElement getTotalLength and getPointAtLength with Math.sqrt preserve exact parity', async () => {
	const { VirtualSVGPathElement } = await loadModule();
	const path = new VirtualSVGPathElement();
	path.setAttribute('d', 'M 0 0 L 3 4 L 3 14 L 15 19');
	assert.equal(path.getTotalLength(), 28);

	const pStart = path.getPointAtLength(0);
	assert.equal(pStart.x, 0);
	assert.equal(pStart.y, 0);

	const pMid = path.getPointAtLength(5);
	assert.equal(pMid.x, 3);
	assert.equal(pMid.y, 4);

	const pSeg = path.getPointAtLength(10);
	assert.equal(pSeg.x, 3);
	assert.equal(pSeg.y, 9);

	const pEnd = path.getPointAtLength(100);
	assert.equal(pEnd.x, 15);
	assert.equal(pEnd.y, 19);

	const pNeg = path.getPointAtLength(-5);
	assert.equal(pNeg.x, 0);
	assert.equal(pNeg.y, 0);

	const empty = new VirtualSVGPathElement();
	assert.equal(empty.getTotalLength(), 0);
	assert.equal(empty.getPointAtLength(5).x, 0);
	assert.equal(empty.getPointAtLength(5).y, 0);
});
