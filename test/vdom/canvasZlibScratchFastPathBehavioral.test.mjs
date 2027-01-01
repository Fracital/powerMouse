import assert from 'node:assert/strict';
import test from 'node:test';
import zlib from 'node:zlib';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { encodeRgbaToPng } from './src/vdom/mdnCanvasGraphics.ts';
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

function inflateIdat(png) {
	let off = 8;
	const chunks = [];
	while (off < png.length) {
		const len =
			(png[off] << 24) |
			(png[off + 1] << 16) |
			(png[off + 2] << 8) |
			png[off + 3];
		const type = String.fromCharCode(
			png[off + 4],
			png[off + 5],
			png[off + 6],
			png[off + 7],
		);
		if (type === 'IDAT') {
			chunks.push(png.subarray(off + 8, off + 8 + len));
		}
		off += 12 + len;
	}
	return zlib.inflateSync(Buffer.concat(chunks));
}

test('encodeRgbaToPng with reused zlib scratch buffers produces exact round-trip scanlines across repeated calls', async () => {
	const { encodeRgbaToPng } = await loadModule();

	for (const [w, h] of [
		[32, 32],
		[128, 128],
		[16, 8],
	]) {
		const rgba = new Uint8Array(w * h * 4);
		for (let i = 0; i < rgba.length; i += 4) {
			const p = i >>> 2;
			rgba[i] = (p * 17) & 255;
			rgba[i + 1] = (p * 31 + 5) & 255;
			rgba[i + 2] = (p * 61 + 19) & 255;
			rgba[i + 3] = 255;
		}
		const png1 = encodeRgbaToPng(w, h, rgba);
		const png2 = encodeRgbaToPng(w, h, rgba);
		assert.deepEqual(png1, png2);

		const raw = inflateIdat(png1);
		const rowBytes = w * 4;
		assert.equal(raw.length, h * (rowBytes + 1));
		for (let y = 0; y < h; y++) {
			const dst = y * (rowBytes + 1);
			assert.equal(raw[dst], 0);
			assert.deepEqual(
				new Uint8Array(raw.subarray(dst + 1, dst + 1 + rowBytes)),
				rgba.subarray(y * rowBytes, (y + 1) * rowBytes),
			);
		}
	}
});
