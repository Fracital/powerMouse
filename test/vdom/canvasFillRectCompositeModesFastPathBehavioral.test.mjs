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

test('fillRect destination-out and destination-in u32 fast paths match _blendPixel', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 96;
	const h = 72;

	for (const op of [
		'destination-out',
		'destination-in',
		'lighter',
		'source-in',
		'source-atop',
		'destination-over',
		'source-out',
		'xor',
		'destination-atop',
	]) {
		for (const ga of [0, 0.5, 1]) {
			for (const clip of [false, true]) {
				const make = () => {
					const c = new VirtualOffscreenCanvas(w, h);
					const ctx = c.getContext('2d');
					// Empty left, opaque middle, partial alpha right
					ctx.fillStyle = '#224466';
					ctx.fillRect(32, 0, 32, h);
					ctx.fillStyle = 'rgba(200, 100, 50, 0.45)';
					ctx.fillRect(64, 0, 32, h);
					if (clip) {
						ctx.beginPath();
						ctx.rect(12, 10, 70, 52);
						ctx.clip();
					}
					ctx.globalCompositeOperation = op;
					ctx.globalAlpha = ga;
					ctx.fillStyle = '#ee6622';
					return { c, ctx };
				};

				const fast = make();
				fast.ctx.fillRect(8, 6, 80, 60);

				const ref = make();
				const fc = ref.ctx._state.fillColor;
				const sa = fc.a * ga;
				const clipMask = ref.ctx._state.clipMask;
				for (let py = 6; py < 66; py++) {
					for (let px = 8; px < 88; px++) {
						const pIdx = py * w + px;
						if (clipMask && clipMask[pIdx] === 0) continue;
						ref.ctx._blendPixel(pIdx * 4, fc.r, fc.g, fc.b, sa);
					}
				}

				assert.deepEqual(
					fast.c.getPixelBuffer(),
					ref.c.getPixelBuffer(),
					`${op} ga=${ga} clip=${clip}`,
				);
			}
		}
	}
});

test('fillRect 256-LUT CSS blend mode u32 fast path matches _blendPixel across all 11 separable modes', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 96;
	const h = 72;
	const modes = [
		'multiply',
		'screen',
		'darken',
		'lighten',
		'overlay',
		'color-dodge',
		'color-burn',
		'hard-light',
		'soft-light',
		'difference',
		'exclusion',
	];

	for (const op of modes) {
		for (const ga of [0.5, 1]) {
			for (const clip of [false, true]) {
				const make = () => {
					const c = new VirtualOffscreenCanvas(w, h);
					const ctx = c.getContext('2d');
					ctx.fillStyle = '#224466';
					ctx.fillRect(32, 0, 32, h);
					ctx.fillStyle = 'rgba(200, 100, 50, 0.45)';
					ctx.fillRect(64, 0, 32, h);
					if (clip) {
						ctx.beginPath();
						ctx.rect(12, 10, 70, 52);
						ctx.clip();
					}
					ctx.globalCompositeOperation = op;
					ctx.globalAlpha = ga;
					ctx.fillStyle = 'rgba(180, 100, 60, 0.8)';
					return { c, ctx };
				};

				const fast = make();
				fast.ctx.fillRect(8, 6, 80, 60);

				const ref = make();
				const fc = ref.ctx._state.fillColor;
				const sa = fc.a * ga;
				const clipMask = ref.ctx._state.clipMask;
				for (let py = 6; py < 66; py++) {
					for (let px = 8; px < 88; px++) {
						const pIdx = py * w + px;
						if (clipMask && clipMask[pIdx] === 0) continue;
						ref.ctx._blendPixel(pIdx * 4, fc.r, fc.g, fc.b, sa);
					}
				}

				assert.deepEqual(
					fast.c.getPixelBuffer(),
					ref.c.getPixelBuffer(),
					`${op} ga=${ga} clip=${clip}`,
				);
			}
		}
	}
});
