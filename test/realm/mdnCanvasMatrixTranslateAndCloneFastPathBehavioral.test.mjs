import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-dommat-'));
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

test('VirtualDOMMatrix translate, translateSelf, and clone preserve 2D/3D parity without aliasing', async () => {
	const { mod, dir } = await loadModules();
	try {
		const m2 = new mod.VirtualDOMMatrix([2, 0.5, -1, 3, 10, 20]);
		const t2 = m2.translate(5, -4);
		assert.equal(t2.is2D, true);
		assert.equal(m2.e, 10);
		assert.equal(m2.f, 20);
		assert.equal(t2.e, 2 * 5 + -1 * -4 + 10);
		assert.equal(t2.f, 0.5 * 5 + 3 * -4 + 20);

		const t3 = m2.translate(1, 2, 3);
		assert.equal(t3.is2D, false);
		assert.equal(t3.m43, 3);
		assert.equal(t3.m44, 1);

		// 3D translateSelf matches full multiply4x4.
		const m3 = new mod.VirtualDOMMatrix([
			1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16,
		]);
		const mul = m3.multiply(
			new mod.VirtualDOMMatrix([
				1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -2, 3, 4, 1,
			]),
		);
		m3.translateSelf(-2, 3, 4);
		assert.equal(m3.is2D, false);
		assert.deepEqual([...m3.toFloat64Array()], [...mul.toFloat64Array()]);

		// Cloned scale does not mutate source.
		const s = m2.scale(2, 3);
		assert.equal(m2.a, 2);
		assert.equal(s.a, 4);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
