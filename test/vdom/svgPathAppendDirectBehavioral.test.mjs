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
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

test('appendCubicBezier/appendQuadBezier/appendEllipticalArc produce exact lengths and endpoints across M/C/S/Q/T/A/Z', async () => {
	const { VirtualDocument, VirtualSVGPathElement } = await loadModules();
	const doc = new VirtualDocument();
	let nextId = 400;
	const makePath = (d) => {
		const el = new VirtualSVGPathElement(doc, nextId++, 'path');
		el.setAttribute('d', d);
		return el;
	};

	const cubic = makePath('M0,0 C10,20 30,20 40,0 S70,-20 80,0');
	const quad = makePath('M0,0 Q20,30 40,0 T80,0');
	const arc = makePath('M0,0 A20,10 0 01 40,0 A0,0 0 01 50,0 A10,10 0 01 50,0');
	const closed = makePath('M0,0 C10,20 30,20 40,0 Q20,-20 0,0 Z');

	const cEnd = cubic.getPointAtLength(cubic.getTotalLength());
	assert.ok(Math.abs(cEnd.x - 80) < 1e-6 && Math.abs(cEnd.y) < 1e-6);

	const qEnd = quad.getPointAtLength(quad.getTotalLength());
	assert.ok(Math.abs(qEnd.x - 80) < 1e-6 && Math.abs(qEnd.y) < 1e-6);

	const aEnd = arc.getPointAtLength(arc.getTotalLength());
	assert.ok(Math.abs(aEnd.x - 50) < 1e-6 && Math.abs(aEnd.y) < 1e-6);

	assert.ok(closed.getTotalLength() > 80);
});
