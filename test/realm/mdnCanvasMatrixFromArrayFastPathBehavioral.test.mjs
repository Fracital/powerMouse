import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-dommat-arr-'));
	const outFile = path.join(dir, 'bundle.mjs');
	try {
		await esbuild.build({
			stdin: {
				contents: `
					export {
						VirtualDOMMatrixReadOnly,
						VirtualDOMMatrix,
					} from './src/vdom/mdnCanvasGraphics.ts';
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

test('VirtualDOMMatrix and VirtualDOMMatrixReadOnly fromFloat32Array/fromFloat64Array/toString preserve exact 16-slot parity', async () => {
	const { mod, dir } = await loadModules();
	try {
		const f32 = new Float32Array([
			1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, -0, 16,
		]);
		const f64 = new Float64Array([
			1, 0, 0, 0, 0, 2, 0, 0, 0, 0, 3, 0, 4, -0, 6, 1,
		]);

		for (const Cls of [mod.VirtualDOMMatrixReadOnly, mod.VirtualDOMMatrix]) {
			const m32 = Cls.fromFloat32Array(f32);
			const m64 = Cls.fromFloat64Array(f64);
			assert.equal(m32.is2D, false);
			assert.equal(m64.is2D, false);
			assert.deepEqual([...m32.toFloat64Array()], [...f32]);
			assert.deepEqual([...m64.toFloat64Array()], [...f64]);
			assert.equal(
				m32.toString(),
				'matrix3d(1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 0, 16)',
			);
			assert.equal(
				m64.toString(),
				'matrix3d(1, 0, 0, 0, 0, 2, 0, 0, 0, 0, 3, 0, 4, 0, 6, 1)',
			);

			assert.throws(
				() => Cls.fromFloat32Array(new Float32Array(15)),
				TypeError,
			);
			assert.throws(
				() => Cls.fromFloat64Array(new Float64Array(17)),
				TypeError,
			);
		}

		// 2D toString still normalizes -0.
		const m2 = new mod.VirtualDOMMatrix([1, -0, 0, 1, 5, -0]);
		assert.equal(m2.toString(), 'matrix(1, 0, 0, 1, 5, 0)');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
