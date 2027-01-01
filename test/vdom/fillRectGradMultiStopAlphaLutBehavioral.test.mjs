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

function maxDiff(a, b) {
	let d = 0;
	for (let i = 0; i < a.length; i++) {
		const diff = Math.abs(a[i] - b[i]);
		if (diff > d) d = diff;
	}
	return d;
}

test('buildGradLut256Alpha matches reference for 4-stop semi-transparent linear, radial, and conic gradients', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 48;
	const h = 36;
	const stops = [
		[0, 'rgba(220, 40, 60, 0.2)'],
		[0.35, 'rgba(40, 200, 90, 0.9)'],
		[0.7, 'rgba(30, 110, 240, 0.45)'],
		[1, 'rgba(240, 210, 50, 0.8)'],
	];

	for (const kind of ['linear', 'radial', 'conic']) {
		for (const ga of [1, 0.75]) {
			for (const bg of ['opaque', 'semi']) {
				const run = (useRef) => {
					const c = new VirtualOffscreenCanvas(w, h);
					const ctx = c.getContext('2d');
					ctx.fillStyle =
						bg === 'opaque' ? '#203040' : 'rgba(60, 90, 120, 0.5)';
					ctx.fillRect(0, 0, w, h);
					ctx.beginPath();
					ctx.rect(4, 3, 40, 30);
					ctx.clip();
					const grad =
						kind === 'linear'
							? ctx.createLinearGradient(4, 4, 44, 32)
							: kind === 'radial'
								? ctx.createRadialGradient(24, 18, 2, 24, 18, 22)
								: ctx.createConicGradient(0.4, 24, 18);
					for (const [off, col] of stops) grad.addColorStop(off, col);
					ctx.globalAlpha = ga;
					ctx.fillStyle = grad;
					if (!useRef) {
						ctx.fillRect(2, 2, 44, 32);
					} else {
						for (let py = 2; py < 34; py++) {
							for (let px = 2; px < 46; px++) {
								if (ctx._ensureClipMask()[py * w + px] === 0) continue;
								const s = grad.sample(px + 0.5, py + 0.5);
								ctx._blendPixel((py * w + px) * 4, s.r, s.g, s.b, s.a * ga);
							}
						}
					}
					return c.getPixelBuffer();
				};
				const diff = maxDiff(run(false), run(true));
				assert.ok(
					diff <= 3,
					`kind=${kind} ga=${ga} bg=${bg}: maxDiff=${diff} > 3`,
				);
			}
		}
	}
});

test('allOpaque multi-stop fillRect with ga<1 and clipMask reuses LUT cleanly', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 48;
	const h = 36;
	const stops = [
		[0, '#dc283c'],
		[0.35, '#28c85a'],
		[0.7, '#1e6ef0'],
		[1, '#f0d232'],
	];

	for (const kind of ['linear', 'radial', 'conic']) {
		const run = (useRef) => {
			const c = new VirtualOffscreenCanvas(w, h);
			const ctx = c.getContext('2d');
			ctx.fillStyle = '#203040';
			ctx.fillRect(0, 0, w, h);
			ctx.beginPath();
			ctx.rect(4, 3, 40, 30);
			ctx.clip();
			const grad =
				kind === 'linear'
					? ctx.createLinearGradient(4, 4, 44, 32)
					: kind === 'radial'
						? ctx.createRadialGradient(24, 18, 2, 24, 18, 22)
						: ctx.createConicGradient(0.4, 24, 18);
			for (const [off, col] of stops) grad.addColorStop(off, col);
			ctx.globalAlpha = 0.8;
			ctx.fillStyle = grad;
			if (!useRef) {
				ctx.fillRect(2, 2, 44, 32);
			} else {
				for (let py = 2; py < 34; py++) {
					for (let px = 2; px < 46; px++) {
						if (ctx._ensureClipMask()[py * w + px] === 0) continue;
						const s = grad.sample(px + 0.5, py + 0.5);
						ctx._blendPixel((py * w + px) * 4, s.r, s.g, s.b, s.a * 0.8);
					}
				}
			}
			return c.getPixelBuffer();
		};
		const diff = maxDiff(run(false), run(true));
		assert.ok(diff <= 2, `opaque ga=0.8 kind=${kind}: maxDiff=${diff} > 2`);
	}
});
