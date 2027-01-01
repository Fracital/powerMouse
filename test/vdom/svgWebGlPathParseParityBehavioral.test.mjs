import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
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

test('mdnWebGlSvg parseSvgPathData zero-slice readNum preserves exact total length and point at length', async () => {
	const { VirtualDocument, VirtualSVGPathElement } = await loadModule();
	const doc = new VirtualDocument();
	let nextId = 100;
	const makePath = (d) => {
		const el = new VirtualSVGPathElement(doc, nextId++, 'path');
		el.setAttribute('d', d);
		return el;
	};

	const el = makePath(
		'M0,0 L10,0 L10,10.5 l-5.5,-.5 H0 V+2.25 C0,1.5e0 0,0.5 0,0',
	);
	const el2 = makePath('M0,2.25 C0,1.5 0,0.5 0,0');
	assert.equal(
		el.getTotalLength(),
		10 + 10.5 + Math.hypot(5.5, 0.5) + 4.5 + 7.75 + el2.getTotalLength(),
	);

	// Verify >15-digit fallback and leading dot/exponent parsing.
	const elBig = makePath('M0,0 L1234567890123456.75,0');
	assert.equal(elBig.getTotalLength(), Number('1234567890123456.75'));

	const elExp = makePath('M+.5,-.25 L+3.5e0,+.75E+0');
	assert.equal(elExp.getTotalLength(), Math.hypot(3, 1));
});
