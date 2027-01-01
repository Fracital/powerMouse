import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-dommat-aff-'));
	const outFile = path.join(dir, 'bundle.mjs');
	try {
		await esbuild.build({
			stdin: {
				contents: `
					export { VirtualDOMMatrix } from './src/vdom/mdnCanvasGraphics.ts';
				`,
				resolveDir: process.cwd(),
				loader: 'ts',
			},
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: outFile,
			logLevel: 'silent',
		});
		const mod = await import(pathToFileURL(outFile).href);
		return { mod, dir };
	} catch (error) {
		fs.rmSync(dir, { recursive: true, force: true });
		throw error;
	}
}

function assertMatClose(actual, expected, eps = 1e-12) {
	const a = actual.toFloat64Array();
	const b = expected.toFloat64Array();
	assert.equal(actual.is2D, expected.is2D);
	for (let i = 0; i < 16; i++) {
		assert.ok(Math.abs(a[i] - b[i]) <= eps, `index ${i}: ${a[i]} !== ${b[i]}`);
	}
}

test('VirtualDOMMatrix scale/skewX/skewY/rotate match full matrix multiplication in 2D and 3D', async () => {
	const { mod, dir } = await loadModules();
	try {
		const m2 = new mod.VirtualDOMMatrix([2, 0.5, -1, 3, 10, 20]);
		assertMatClose(
			m2.scale(2, 3),
			m2.multiply(new mod.VirtualDOMMatrix([2, 0, 0, 3, 0, 0])),
		);
		const tX = Math.tan((15 * Math.PI) / 180);
		assertMatClose(
			m2.skewX(15),
			m2.multiply(new mod.VirtualDOMMatrix([1, 0, tX, 1, 0, 0])),
		);
		const tY = Math.tan((-12 * Math.PI) / 180);
		assertMatClose(
			m2.skewY(-12),
			m2.multiply(new mod.VirtualDOMMatrix([1, tY, 0, 1, 0, 0])),
		);
		const rad = (45 * Math.PI) / 180;
		const c = Math.cos(rad);
		const s = Math.sin(rad);
		assertMatClose(
			m2.rotate(45),
			m2.multiply(new mod.VirtualDOMMatrix([c, s, -s, c, 0, 0])),
		);

		const m3 = new mod.VirtualDOMMatrix([
			1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16,
		]);
		assertMatClose(
			m3.scale(2, 3, 4),
			m3.multiply(
				new mod.VirtualDOMMatrix([
					2, 0, 0, 0, 0, 3, 0, 0, 0, 0, 4, 0, 0, 0, 0, 1,
				]),
			),
		);
		assertMatClose(
			m3.skewX(15),
			m3.multiply(
				new mod.VirtualDOMMatrix([
					1,
					0,
					0,
					0,
					tX,
					1,
					0,
					0,
					0,
					0,
					1,
					0,
					0,
					0,
					0,
					1,
				]),
			),
		);
		assertMatClose(
			m3.skewY(-12),
			m3.multiply(
				new mod.VirtualDOMMatrix([
					1,
					tY,
					0,
					0,
					0,
					1,
					0,
					0,
					0,
					0,
					1,
					0,
					0,
					0,
					0,
					1,
				]),
			),
		);
		assertMatClose(
			m3.rotate(0, 0, 45),
			m3.multiply(
				new mod.VirtualDOMMatrix([
					c,
					s,
					0,
					0,
					-s,
					c,
					0,
					0,
					0,
					0,
					1,
					0,
					0,
					0,
					0,
					1,
				]),
			),
		);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
