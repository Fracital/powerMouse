import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				VirtualHTMLCanvasElement,
				VirtualCanvasRenderingContext2D,
				encodeRgbaToPng,
			} from './src/vdom/mdnCanvasGraphics.ts';
		`,
		resolveDir: process.cwd(),
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
});

const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const {
	VirtualHTMLCanvasElement,
	VirtualCanvasRenderingContext2D,
	encodeRgbaToPng,
} = mod;

describe('src/vdom/mdnCanvasGraphics.ts VirtualCanvasRenderingContext2D behavioral', () => {
	test('handles save/restore state stack and transform matrix operations', () => {
		const canvas = new VirtualHTMLCanvasElement(32, 32);
		const ctx = canvas.getContext('2d');
		assert.equal(ctx instanceof VirtualCanvasRenderingContext2D, true);

		ctx.fillStyle = '#ff0000';
		ctx.save();
		ctx.fillStyle = '#00ff00';
		ctx.translate(10, 5);
		ctx.scale(2, 3);
		const t = ctx.getTransform();
		assert.equal(t.a, 2);
		assert.equal(t.d, 3);
		assert.equal(t.e, 10);
		assert.equal(t.f, 5);

		ctx.restore();
		assert.equal(ctx.fillStyle, '#ff0000');
		const reset = ctx.getTransform();
		assert.equal(reset.a, 1);
		assert.equal(reset.d, 1);
		assert.equal(reset.e, 0);
		assert.equal(reset.f, 0);

		ctx.setTransform(1, 0, 0, 1, 7, 8);
		assert.equal(ctx.getTransform().e, 7);
		ctx.resetTransform();
		assert.equal(ctx.getTransform().e, 0);
	});

	test('fillRect, clearRect, getImageData/putImageData, and encodeRgbaToPng work on real pixels', () => {
		const canvas = new VirtualHTMLCanvasElement(8, 8);
		const ctx = canvas.getContext('2d');

		ctx.fillStyle = '#0080ff';
		ctx.fillRect(2, 2, 4, 4);

		const hit = ctx.getImageData(3, 3, 1, 1);
		assert.deepEqual(Array.from(hit.data), [0, 128, 255, 255]);

		ctx.clearRect(3, 3, 1, 1);
		const cleared = ctx.getImageData(3, 3, 1, 1);
		assert.deepEqual(Array.from(cleared.data), [0, 0, 0, 0]);

		const custom = ctx.createImageData(2, 2);
		custom.data.set([
			255, 0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255,
		]);
		ctx.putImageData(custom, 0, 0);
		assert.deepEqual(
			Array.from(ctx.getImageData(1, 1, 1, 1).data),
			[255, 0, 0, 255],
		);

		const all = ctx.getImageData(0, 0, 8, 8);
		const png = encodeRgbaToPng(8, 8, all.data);
		assert.ok(png instanceof Uint8Array);
		assert.deepEqual(Array.from(png.slice(0, 4)), [0x89, 0x50, 0x4e, 0x47]);
	});
});
