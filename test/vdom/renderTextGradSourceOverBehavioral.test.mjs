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

test('_renderTextGradSourceOver matches fallback gradient fillText across unclipped, clipped, and translated transforms', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 180;
	const h = 48;

	for (const tc of [
		{ name: 'plain', clip: false, tx: 0, ty: 0 },
		{ name: 'clipped', clip: true, tx: 0, ty: 0 },
		{ name: 'translated', clip: false, tx: 8, ty: 4 },
	]) {
		const run = (forceFallback) => {
			const c = new VirtualOffscreenCanvas(w, h);
			const ctx = c.getContext('2d');
			ctx.fillStyle = '#182438';
			ctx.fillRect(0, 0, w, h);
			if (tc.clip) {
				ctx.beginPath();
				ctx.rect(12, 8, 130, 28);
				ctx.clip();
			}
			if (tc.tx || tc.ty) ctx.translate(tc.tx, tc.ty);
			ctx.font = '24px sans-serif';
			const g = ctx.createLinearGradient(8, 8, 160, 36);
			g.addColorStop(0, '#e04030');
			g.addColorStop(0.5, '#28c85a');
			g.addColorStop(1, '#1e6ef0');
			ctx.fillStyle = g;
			if (forceFallback) {
				ctx.globalAlpha = 0.9999999;
			}
			ctx.fillText('HELLO', 10, 32);
			return c.getPixelBuffer();
		};
		const diff = maxDiff(run(false), run(true));
		assert.ok(diff <= 2, `${tc.name}: maxDiff=${diff} > 2`);
	}
});

test('_renderTextGradSourceOver preserves exact glyph cell boundaries for long strings', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 256;
	const h = 128;

	for (const [text, ta] of [
		['Stomp Canvas 2D', 'left'],
		['ABCDEFGHIJKLMN', 'center'],
	]) {
		const run = (forceFallback) => {
			const c = new VirtualOffscreenCanvas(w, h);
			const ctx = c.getContext('2d');
			ctx.font = '24px sans-serif';
			ctx.textAlign = ta;
			const g = ctx.createLinearGradient(0, 0, w, 0);
			g.addColorStop(0, '#ff3366');
			g.addColorStop(0.5, '#33cc66');
			g.addColorStop(1, '#3366ff');
			ctx.fillStyle = g;
			if (forceFallback) ctx.globalAlpha = 0.9999999;
			ctx.fillText(text, 8, 40);
			return c.getPixelBuffer();
		};
		const diff = maxDiff(run(false), run(true));
		assert.ok(diff <= 1, `${text} (${ta}): maxDiff=${diff} > 1`);
	}
});
