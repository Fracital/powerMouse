import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualOffscreenCanvas } from './src/vdom/mdnCanvasGraphics.ts';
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

test('translucent fillRect fast path matches scalar parity for empty (da=0), opaque (da=255), and translucent dst', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const canvas = new VirtualOffscreenCanvas(32, 32);
	const ctx = canvas.getContext('2d');
	const buf = canvas.getPixelBuffer();

	// 1. Empty dst (da === 0).
	ctx.fillStyle = 'rgba(200, 100, 50, 0.5)';
	ctx.fillRect(0, 0, 10, 10);
	assert.equal(buf[0], 200);
	assert.equal(buf[1], 100);
	assert.equal(buf[2], 50);
	assert.equal(buf[3], 128);

	// 2. Opaque dst (da === 255).
	ctx.fillStyle = 'rgba(40, 80, 160, 1)';
	ctx.fillRect(10, 0, 10, 10);
	ctx.fillStyle = 'rgba(240, 40, 20, 0.25)';
	ctx.fillRect(10, 0, 10, 10);
	const oOff = 10 * 4;
	assert.equal(buf[oOff], Math.round(240 * 0.25 + 40 * 0.75));
	assert.equal(buf[oOff + 1], Math.round(40 * 0.25 + 80 * 0.75));
	assert.equal(buf[oOff + 2], Math.round(20 * 0.25 + 160 * 0.75));
	assert.equal(buf[oOff + 3], 255);

	// 3. Translucent dst (0 < da < 255) matches clipped scalar path.
	const ref = new VirtualOffscreenCanvas(32, 32);
	const refCtx = ref.getContext('2d');
	refCtx.beginPath();
	refCtx.rect(0, 0, 32, 32);
	refCtx.clip();
	refCtx.fillStyle = 'rgba(200, 100, 50, 0.5)';
	refCtx.fillRect(0, 0, 10, 10);
	refCtx.fillStyle = 'rgba(40, 80, 160, 1)';
	refCtx.fillRect(10, 0, 10, 10);
	refCtx.fillStyle = 'rgba(240, 40, 20, 0.25)';
	refCtx.fillRect(10, 0, 10, 10);

	// Overlay translucent fill across all 3 regions.
	ctx.fillStyle = 'rgba(10, 200, 90, 0.4)';
	ctx.fillRect(0, 0, 32, 32);
	refCtx.fillStyle = 'rgba(10, 200, 90, 0.4)';
	refCtx.fillRect(0, 0, 32, 32);
	assert.deepEqual(buf, ref.getPixelBuffer());
});

test('translucent fillRect opaque-dst fast path beats scalar division loop on 300x150 (15r paired/rotated)', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 300;
	const h = 150;
	const canvas = new VirtualOffscreenCanvas(w, h);
	const ctx = canvas.getContext('2d');
	ctx.fillStyle = '#224466';
	ctx.fillRect(0, 0, w, h);
	ctx.fillStyle = 'rgba(220, 100, 40, 0.5)';

	const scalarCanvas = new VirtualOffscreenCanvas(w, h);
	const scalarCtx = scalarCanvas.getContext('2d');
	scalarCtx.beginPath();
	scalarCtx.rect(0, 0, w, h);
	scalarCtx.clip();
	scalarCtx.fillStyle = '#224466';
	scalarCtx.fillRect(0, 0, w, h);
	scalarCtx.fillStyle = 'rgba(220, 100, 40, 0.5)';

	const buf = canvas.getPixelBuffer();
	const sBuf = scalarCanvas.getPixelBuffer();
	const scalar = () => {
		scalarCtx.fillRect(0, 0, w, h);
		return sBuf[0];
	};
	const fast = () => {
		ctx.fillRect(0, 0, w, h);
		return buf[0];
	};

	const iters = 20;
	let sink = 0;
	for (let i = 0; i < 6; i++) sink += scalar() + fast();
	const ts = [];
	const tf = [];
	for (let r = 0; r < 15; r++) {
		const ms = () => {
			const t0 = performance.now();
			for (let i = 0; i < iters; i++) sink += scalar();
			return ((performance.now() - t0) * 1000) / iters;
		};
		const mf = () => {
			const t0 = performance.now();
			for (let i = 0; i < iters; i++) sink += fast();
			return ((performance.now() - t0) * 1000) / iters;
		};
		if (r % 2 === 0) {
			ts.push(ms());
			tf.push(mf());
		} else {
			tf.push(mf());
			ts.push(ms());
		}
	}
	ts.sort((a, b) => a - b);
	tf.sort((a, b) => a - b);
	assert.ok(sink >= 0);
	assert.ok(
		tf[7] < ts[7],
		`300x150: expected fast translucent fillRect p50 (${tf[7].toFixed(2)}us) < scalar p50 (${ts[7].toFixed(2)}us)`,
	);
});
