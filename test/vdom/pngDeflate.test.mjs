import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inflateSync } from 'node:zlib';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const bundlePath = `${outDir}png-deflate-bundle.mjs`;

await esbuild.build({
	entryPoints: [`${root}src/vdom/mdnCanvasGraphics.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundlePath,
	logLevel: 'silent',
});

const { encodeRgbaToPng } = await import(pathToFileURL(bundlePath).href);

const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const IEND_CRC = 0xae426082;

function parsePngChunks(png) {
	assert.deepEqual(Array.from(png.subarray(0, 8)), PNG_SIGNATURE);
	const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
	const chunks = [];
	let offset = 8;
	while (offset < png.length) {
		const len = view.getUint32(offset, false);
		const type = Buffer.from(png.subarray(offset + 4, offset + 8)).toString(
			'ascii',
		);
		const data = png.subarray(offset + 8, offset + 8 + len);
		const crc = view.getUint32(offset + 8 + len, false);
		chunks.push({ type, data, crc });
		offset += 12 + len;
	}
	assert.equal(offset, png.length, 'PNG chunks must end cleanly at EOF');
	return chunks;
}

function buildExpectedScanlines(width, height, rgba) {
	const rowBytes = width * 4;
	const expected = new Uint8Array(height * (rowBytes + 1));
	for (let y = 0; y < height; y++) {
		const dst = y * (rowBytes + 1);
		expected[dst] = 0;
		expected.set(rgba.subarray(y * rowBytes, (y + 1) * rowBytes), dst + 1);
	}
	return expected;
}

describe('encodeRgbaToPng DEFLATE compression', () => {
	test('2000x200 mostly-solid/gradient RGBA compresses to < 64 KB and inflates losslessly', () => {
		const width = 2000;
		const height = 200;
		const rgba = new Uint8ClampedArray(width * height * 4);

		// Mostly solid background with a horizontal gradient band in the middle
		// and a vertical gradient strip on the left (FingerprintJS-style canvas).
		for (let y = 0; y < height; y++) {
			for (let x = 0; x < width; x++) {
				const idx = (y * width + x) * 4;
				if (y >= 80 && y < 120 && x >= 100 && x < 500) {
					rgba[idx] = Math.floor(((x - 100) / 400) * 255);
					rgba[idx + 1] = 128;
					rgba[idx + 2] = 255 - rgba[idx];
					rgba[idx + 3] = 255;
				} else if (x < 40) {
					rgba[idx] = 20;
					rgba[idx + 1] = Math.floor((y / height) * 255);
					rgba[idx + 2] = 200;
					rgba[idx + 3] = 255;
				} else {
					rgba[idx] = 245;
					rgba[idx + 1] = 248;
					rgba[idx + 2] = 250;
					rgba[idx + 3] = 255;
				}
			}
		}

		const png = encodeRgbaToPng(width, height, rgba);
		const rawLen = width * height * 4;
		assert.ok(
			png.length < 64 * 1024,
			`Expected 2000x200 PNG to be < 64 KB, got ${png.length} bytes (raw ${rawLen})`,
		);

		const chunks = parsePngChunks(png);
		assert.equal(chunks[0].type, 'IHDR');
		const ihdrView = new DataView(
			chunks[0].data.buffer,
			chunks[0].data.byteOffset,
			chunks[0].data.byteLength,
		);
		assert.equal(ihdrView.getUint32(0, false), width);
		assert.equal(ihdrView.getUint32(4, false), height);
		assert.equal(chunks[0].data[8], 8);
		assert.equal(chunks[0].data[9], 6);

		const idatChunks = chunks.filter((c) => c.type === 'IDAT');
		assert.ok(idatChunks.length >= 1);
		const idatData = Buffer.concat(idatChunks.map((c) => c.data));
		assert.equal(idatData[0], 0x78, 'zlib CMF must be 0x78');
		assert.equal((idatData[0] * 256 + idatData[1]) % 31, 0, 'zlib FCHECK');

		const inflated = inflateSync(idatData);
		const expected = buildExpectedScanlines(width, height, rgba);
		assert.equal(inflated.length, expected.length);
		assert.equal(Buffer.compare(inflated, expected), 0);

		const iend = chunks[chunks.length - 1];
		assert.equal(iend.type, 'IEND');
		assert.equal(iend.data.length, 0);
		assert.equal(iend.crc, IEND_CRC);
	});

	test('incompressible random RGBA falls back cleanly and inflates losslessly', () => {
		const width = 64;
		const height = 64;
		const rgba = new Uint8ClampedArray(width * height * 4);
		let seed = 0x12345678;
		for (let i = 0; i < rgba.length; i++) {
			seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
			rgba[i] = seed >>> 24;
		}

		const png = encodeRgbaToPng(width, height, rgba);
		const chunks = parsePngChunks(png);
		const idatData = Buffer.concat(
			chunks.filter((c) => c.type === 'IDAT').map((c) => c.data),
		);
		const inflated = inflateSync(idatData);
		const expected = buildExpectedScanlines(width, height, rgba);
		assert.equal(Buffer.compare(inflated, expected), 0);
		assert.equal(chunks[chunks.length - 1].crc, IEND_CRC);
	});
});
