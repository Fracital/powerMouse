import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { encodeBase64 } from './src/base64.ts';
				export { VirtualOffscreenCanvas, VirtualHTMLCanvasElement } from './src/vdom/mdnCanvasGraphics.ts';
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

test('encodeBase64 matches Node base64 across 9663B, 65536B, and 262144B and toDataURL emits valid PNG data URL', async () => {
	const { encodeBase64, VirtualHTMLCanvasElement } = await loadModule();

	for (const len of [0, 1, 2, 3, 9663, 65536, 262144]) {
		const bytes = new Uint8Array(len);
		for (let i = 0; i < len; i++) bytes[i] = (i * 131 + 17) & 255;
		assert.equal(
			encodeBase64(bytes),
			Buffer.from(bytes).toString('base64'),
			`mismatch at len=${len}`,
		);
	}

	const canvas = new VirtualHTMLCanvasElement();
	canvas.width = 16;
	canvas.height = 12;
	const ctx = canvas.getContext('2d');
	ctx.fillStyle = '#e04030';
	ctx.fillRect(2, 2, 12, 8);
	const url = canvas.toDataURL('image/png');
	assert.ok(url.startsWith('data:image/png;base64,'));
	const raw = Buffer.from(url.slice('data:image/png;base64,'.length), 'base64');
	assert.deepEqual(
		[...raw.subarray(0, 8)],
		[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
	);
});

test('adler32 4x unroll produces valid zlib checksum inside PNG IDAT across sizes', async () => {
	const { VirtualHTMLCanvasElement } = await loadModule();
	const { inflateSync } = await import('node:zlib');

	for (const [cw, ch] of [
		[1, 1],
		[2, 2],
		[3, 1],
		[64, 48],
		[256, 256],
	]) {
		const canvas = new VirtualHTMLCanvasElement();
		canvas.width = cw;
		canvas.height = ch;
		const ctx = canvas.getContext('2d');
		const g = ctx.createLinearGradient(0, 0, cw, ch);
		g.addColorStop(0, '#ff3366');
		g.addColorStop(1, '#3366ff');
		ctx.fillStyle = g;
		ctx.fillRect(0, 0, cw, ch);
		const url = canvas.toDataURL('image/png');
		const png = Buffer.from(
			url.slice('data:image/png;base64,'.length),
			'base64',
		);
		const idatChunks = [];
		let off = 8;
		while (off + 8 <= png.length) {
			const len = png.readUInt32BE(off);
			const type = png.subarray(off + 4, off + 8).toString('ascii');
			if (type === 'IDAT')
				idatChunks.push(png.subarray(off + 8, off + 8 + len));
			off += 12 + len;
		}
		const raw = inflateSync(Buffer.concat(idatChunks));
		assert.equal(raw.length, ch * (1 + cw * 4));
	}

	// Noisy 256x256 triggers early bailout to zlibStore(raw)
	const noisy = new VirtualHTMLCanvasElement();
	noisy.width = 256;
	noisy.height = 256;
	const nCtx = noisy.getContext('2d');
	const img = nCtx.createImageData(256, 256);
	let seed = 0x12345678;
	for (let i = 0; i < img.data.length; i++) {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
		img.data[i] = seed >>> 24;
	}
	nCtx.putImageData(img, 0, 0);
	const nUrl = noisy.toDataURL('image/png');
	const nPng = Buffer.from(
		nUrl.slice('data:image/png;base64,'.length),
		'base64',
	);
	const nIdat = [];
	let nOff = 8;
	while (nOff + 8 <= nPng.length) {
		const len = nPng.readUInt32BE(nOff);
		const type = nPng.subarray(nOff + 4, nOff + 8).toString('ascii');
		if (type === 'IDAT') nIdat.push(nPng.subarray(nOff + 8, nOff + 8 + len));
		nOff += 12 + len;
	}
	assert.equal(inflateSync(Buffer.concat(nIdat)).length, 256 * (1 + 256 * 4));
});
