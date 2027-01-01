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

test('_renderTextGradOp matches fallback across all 7 blend ops, fillText/strokeText, and clip', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const ops = [
		'multiply',
		'screen',
		'overlay',
		'darken',
		'lighten',
		'difference',
		'exclusion',
	];
	for (const op of ops) {
		for (const stroke of [false, true]) {
			for (const clipped of [false, true]) {
				const fast = new VirtualOffscreenCanvas(180, 64);
				const ref = new VirtualOffscreenCanvas(180, 64);
				const fc = fast.getContext('2d');
				const rc = ref.getContext('2d');
				for (const ctx of [fc, rc]) {
					ctx.fillStyle = 'rgba(60, 120, 180, 1)';
					ctx.fillRect(0, 0, 180, 64);
					if (clipped) {
						ctx.beginPath();
						ctx.rect(12, 8, 130, 44);
						ctx.clip();
						ctx._ensureClipMask();
					}
					ctx.font = 'bold 28px sans-serif';
					ctx.globalCompositeOperation = op;
				}
				const makeGrad = (ctx) => {
					const g = ctx.createLinearGradient(0, 0, 180, 64);
					g.addColorStop(0, 'rgba(240, 60, 80, 1)');
					g.addColorStop(0.5, 'rgba(50, 210, 100, 1)');
					g.addColorStop(1, 'rgba(40, 80, 240, 1)');
					return g;
				};
				if (stroke) {
					fc.strokeStyle = makeGrad(fc);
					fc.strokeText('Stomp', 8, 42);
					rc._state.matrix[1] = 1e-9;
					rc.strokeStyle = makeGrad(rc);
					rc.strokeText('Stomp', 8, 42);
				} else {
					fc.fillStyle = makeGrad(fc);
					fc.fillText('Stomp', 8, 42);
					rc._state.matrix[1] = 1e-9;
					rc.fillStyle = makeGrad(rc);
					rc.fillText('Stomp', 8, 42);
				}
				const fb = fast.getPixelBuffer();
				const rb = ref.getPixelBuffer();
				let maxDiff = 0;
				for (let i = 0; i < fb.length; i++) {
					const d = Math.abs(fb[i] - rb[i]);
					if (d > maxDiff) maxDiff = d;
				}
				const limit = op === 'overlay' ? 3 : 2;
				assert.ok(
					maxDiff <= limit,
					`${op} stroke=${stroke} clipped=${clipped} maxDiff=${maxDiff}`,
				);
			}
		}
	}
});
