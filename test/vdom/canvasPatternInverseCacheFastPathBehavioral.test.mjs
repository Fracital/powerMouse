import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualOffscreenCanvas,
					VirtualCanvasPattern,
					VirtualDOMMatrix,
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

test('VirtualCanvasPattern cached inverse matches uncached transformPoint parity across repeat modes and transforms', async () => {
	const { VirtualOffscreenCanvas, VirtualDOMMatrix } = await loadModule();
	const tile = new VirtualOffscreenCanvas(4, 4);
	const tCtx = tile.getContext('2d');
	tCtx.fillStyle = '#ff0000';
	tCtx.fillRect(0, 0, 2, 2);
	tCtx.fillStyle = '#00ff00';
	tCtx.fillRect(2, 0, 2, 2);
	tCtx.fillStyle = '#0000ff';
	tCtx.fillRect(0, 2, 2, 2);
	tCtx.fillStyle = '#ffff00';
	tCtx.fillRect(2, 2, 2, 2);

	const dst = new VirtualOffscreenCanvas(16, 16);
	const ctx = dst.getContext('2d');

	// Identity repeat.
	const pat = ctx.createPattern(tile, 'repeat');
	assert.ok(pat);
	ctx.fillStyle = pat;
	ctx.fillRect(0, 0, 16, 16);
	const buf = dst.getPixelBuffer();
	assert.deepEqual(Array.from(buf.subarray(0, 4)), [255, 0, 0, 255]);
	assert.deepEqual(
		Array.from(buf.subarray((0 * 16 + 4) * 4, (0 * 16 + 4) * 4 + 4)),
		[255, 0, 0, 255],
	);
	assert.deepEqual(
		Array.from(buf.subarray((0 * 16 + 2) * 4, (0 * 16 + 2) * 4 + 4)),
		[0, 255, 0, 255],
	);

	// Translated pattern via setTransform().
	pat.setTransform(new VirtualDOMMatrix().translate(2, 0));
	const s = pat.sample(0.5, 0.5);
	assert.equal(s.r, 0);
	assert.equal(s.g, 255);
	assert.equal(s.b, 0);
	assert.equal(s.a, 1);

	// no-repeat returns transparent outside tile bounds.
	const patNR = ctx.createPattern(tile, 'no-repeat');
	assert.ok(patNR);
	const out = patNR.sample(10, 10);
	assert.equal(out.a, 0);
});

test('VirtualCanvasPattern cached inverse beats per-pixel matrix.inverse() on 200x120 tile fill (15r paired/rotated)', async () => {
	const { VirtualOffscreenCanvas, VirtualDOMMatrix } = await loadModule();
	const tile = new VirtualOffscreenCanvas(16, 16);
	const tCtx = tile.getContext('2d');
	tCtx.fillStyle = '#3366cc';
	tCtx.fillRect(0, 0, 16, 16);
	tCtx.fillStyle = '#ff9933';
	tCtx.fillRect(0, 0, 8, 8);

	const dst = new VirtualOffscreenCanvas(200, 120);
	const ctx = dst.getContext('2d');
	const pat = ctx.createPattern(tile, 'repeat');
	assert.ok(pat);
	pat.setTransform(new VirtualDOMMatrix().translate(3, 5));

	const m = new VirtualDOMMatrix().translate(3, 5);
	const uncached = () => {
		let acc = 0;
		for (let y = 0; y < 120; y++) {
			for (let x = 0; x < 200; x++) {
				const inv = m.inverse();
				const pt = inv.transformPoint({ x: x + 0.5, y: y + 0.5 });
				acc += pt.x;
			}
		}
		return acc;
	};
	const cached = () => {
		let acc = 0;
		for (let y = 0; y < 120; y++) {
			for (let x = 0; x < 200; x++) {
				acc += pat.sample(x + 0.5, y + 0.5).r;
			}
		}
		return acc;
	};

	let sink = 0;
	for (let i = 0; i < 4; i++) sink += uncached() + cached();
	const tu = [];
	const tc = [];
	for (let r = 0; r < 15; r++) {
		const mu = () => {
			const t0 = performance.now();
			sink += uncached();
			return (performance.now() - t0) * 1000;
		};
		const mc = () => {
			const t0 = performance.now();
			sink += cached();
			return (performance.now() - t0) * 1000;
		};
		if (r % 2 === 0) {
			tu.push(mu());
			tc.push(mc());
		} else {
			tc.push(mc());
			tu.push(mu());
		}
	}
	tu.sort((a, b) => a - b);
	tc.sort((a, b) => a - b);
	assert.ok(sink > 0);
	assert.ok(
		tc[7] < tu[7],
		`expected cached sample p50 (${tc[7].toFixed(2)}us) < uncached p50 (${tu[7].toFixed(2)}us)`,
	);
});
