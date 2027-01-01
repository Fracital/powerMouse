import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualPath2D } from './src/vdom/mdnCanvasGraphics.ts';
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

test('_parseSvgPath zero-slice readNum produces exact coordinates across ints, floats, leading dots, exponents, and >15 digits', async () => {
	const { VirtualPath2D } = await loadModule();

	const p1 = new VirtualPath2D(
		'M10,20 L-15.5,30.25 l.5,-.75 H42 V-8.125 C1e1,2.5e+1 12.34567890123456,-4.25e-1 50,60 Q70.125,80.5 90,100 Z',
	);
	const ref = new VirtualPath2D();
	ref.moveTo(10, 20);
	ref.lineTo(-15.5, 30.25);
	ref.lineTo(-15, 29.5);
	ref.lineTo(42, 29.5);
	ref.lineTo(42, -8.125);
	ref.bezierCurveTo(10, 25, 12.34567890123456, -0.425, 50, 60);
	ref.quadraticCurveTo(70.125, 80.5, 90, 100);
	ref.closePath();
	assert.deepEqual(p1.getSubpaths(), ref.getSubpaths());

	// Verify arc command with compact flags parses end point accurately.
	const pArc = new VirtualPath2D('M90,100 A10,10 0 01 110,120');
	const arcPts = pArc.getSubpaths()[0].points;
	const arcLast = arcPts[arcPts.length - 1];
	assert.ok(Math.abs(arcLast.x - 110) < 1e-6);
	assert.ok(Math.abs(arcLast.y - 120) < 1e-6);

	// Verify >15-digit fallback matches Number() exactly.
	const bigStr = '1234567890123456.789';
	const pBig = new VirtualPath2D(`M${bigStr},0.12345678901234567`);
	const bigPt = pBig.getSubpaths()[0].points[0];
	assert.equal(bigPt.x, Number(bigStr));
	assert.equal(bigPt.y, Number('0.12345678901234567'));

	// Verify signed/exponent/leading-dot/empty edge cases.
	const pEdge = new VirtualPath2D('M+.5,-.25 L+1.5e2,-2.5E-2 L10.0,20.0');
	const ePts = pEdge.getSubpaths()[0].points;
	assert.deepEqual(ePts, [
		{ x: 0.5, y: -0.25 },
		{ x: 150, y: -0.025 },
		{ x: 10, y: 20 },
	]);
});
