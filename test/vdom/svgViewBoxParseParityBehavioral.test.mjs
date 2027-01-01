import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
				export { VirtualSVGSVGElement } from './src/vdom/mdnWebGlSvg.ts';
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

test('parseSvgViewBox zero-slice parser matches Number() across ints, floats, leading dots, exponents, >15 digits, and invalid inputs', async () => {
	const { VirtualDocument, VirtualSVGSVGElement } = await loadModules();
	const doc = new VirtualDocument();
	const svg = new VirtualSVGSVGElement(doc, 300, 'svg');

	const cases = [
		['0 0 800 600', [0, 0, 800, 600]],
		['-10.5, +.25, 100.125, 200.5', [-10.5, 0.25, 100.125, 200.5]],
		[
			'1e2 -2.5E1 1234567890123456.5 400',
			[100, -25, Number('1234567890123456.5'), 400],
		],
		['0 0 100', [0, 0, 0, 0]],
		['0 0 bad 100', [0, 0, 0, 0]],
	];

	for (const [raw, expected] of cases) {
		svg.setAttribute('viewBox', raw);
		const r = svg.viewBox.baseVal;
		assert.deepEqual(
			[r.x, r.y, r.width, r.height],
			expected,
			`viewBox="${raw}"`,
		);
	}
});
