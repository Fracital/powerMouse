import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualImageData,
					encodeRgbaToPng,
				} from './src/vdom/mdnCanvasGraphics.ts';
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

test('VirtualImageData validates dimensions, byte length, and colorSpace', async () => {
	const { VirtualImageData } = await loadModule();

	const blank = new VirtualImageData(3, 2, { colorSpace: 'display-p3' });
	assert.equal(blank.width, 3);
	assert.equal(blank.height, 2);
	assert.equal(blank.data.length, 24);
	assert.equal(blank.colorSpace, 'display-p3');

	const raw = new Uint8ClampedArray(16);
	const fromBuf = new VirtualImageData(raw, 2, 2);
	assert.equal(fromBuf.width, 2);
	assert.equal(fromBuf.height, 2);
	assert.equal(fromBuf.data, raw);
	assert.equal(fromBuf.colorSpace, 'srgb');

	assert.throws(() => new VirtualImageData(0, 2), RangeError);
	assert.throws(
		() => new VirtualImageData(new Uint8ClampedArray(3), 1),
		RangeError,
	);
	assert.throws(
		() => new VirtualImageData(new Uint8ClampedArray(12), 2),
		RangeError,
	);
	assert.throws(
		() => new VirtualImageData(new Uint8ClampedArray(16), 2, 3),
		RangeError,
	);
});

test('encodeRgbaToPng emits valid PNG signature, IHDR, IDAT, and IEND chunks', async () => {
	const { encodeRgbaToPng } = await loadModule();
	const rgba = new Uint8ClampedArray([255, 0, 0, 255, 0, 255, 0, 255]);
	const png = encodeRgbaToPng(2, 1, rgba);
	const sig = [137, 80, 78, 71, 13, 10, 26, 10];
	assert.deepEqual(Array.from(png.subarray(0, 8)), sig);

	const dv = new DataView(png.buffer, png.byteOffset, png.byteLength);
	assert.equal(dv.getUint32(8, false), 13);
	assert.equal(String.fromCharCode(...png.subarray(12, 16)), 'IHDR');
	assert.equal(dv.getUint32(16, false), 2);
	assert.equal(dv.getUint32(20, false), 1);
	assert.equal(png[24], 8);
	assert.equal(png[25], 6);

	const tailType = String.fromCharCode(
		...png.subarray(png.length - 8, png.length - 4),
	);
	assert.equal(tailType, 'IEND');
});
