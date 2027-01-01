import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

let harnessId = 0;

async function loadSvgPreserveAspectRatio() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { VirtualSVGPreserveAspectRatio } from './src/vdom/mdnWebGlSvg.ts';`,
			resolveDir: rootDir,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code, 'utf8').toString('base64') +
		`#${++harnessId}`;
	const mod = await import(url);
	return mod.VirtualSVGPreserveAspectRatio;
}

test('VirtualSVGPreserveAspectRatio validates align (1..10) and meetOrSlice (1..2)', async () => {
	const PAR = await loadSvgPreserveAspectRatio();
	const par = new PAR();

	assert.equal(par.align, PAR.SVG_PRESERVEASPECTRATIO_XMIDYMID);
	assert.equal(par.meetOrSlice, PAR.SVG_MEETORSLICE_MEET);

	for (let v = 1; v <= 10; v++) {
		par.align = v;
		assert.equal(par.align, v);
	}
	for (const bad of [0, -1, 11, 1.5, NaN, Infinity]) {
		assert.throws(() => {
			par.align = bad;
		}, TypeError);
	}
	assert.equal(par.align, 10);

	for (const v of [1, 2]) {
		par.meetOrSlice = v;
		assert.equal(par.meetOrSlice, v);
	}
	for (const bad of [0, -1, 3, 1.5, NaN, Infinity]) {
		assert.throws(() => {
			par.meetOrSlice = bad;
		}, TypeError);
	}
	assert.equal(par.meetOrSlice, 2);
});
