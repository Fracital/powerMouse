import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				VirtualDOMRectReadOnly,
				VirtualDOMRect,
			} from './src/vdom/mdnDomCore.ts';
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

const { VirtualDOMRectReadOnly, VirtualDOMRect } = mod;

describe('src/vdom/mdnDomCore.ts VirtualDOMRect and VirtualDOMRectReadOnly behavioral', () => {
	test('computes normalized top/right/bottom/left for negative width and height', () => {
		const ro = VirtualDOMRectReadOnly.fromRect({
			x: 10,
			y: 20,
			width: -4,
			height: -6,
		});
		assert.equal(ro.x, 10);
		assert.equal(ro.y, 20);
		assert.equal(ro.width, -4);
		assert.equal(ro.height, -6);
		assert.equal(ro.left, 6);
		assert.equal(ro.right, 10);
		assert.equal(ro.top, 14);
		assert.equal(ro.bottom, 20);
		assert.deepEqual(ro.toJSON(), {
			x: 10,
			y: 20,
			width: -4,
			height: -6,
			top: 14,
			right: 10,
			bottom: 20,
			left: 6,
		});
	});

	test('VirtualDOMRect mutates coordinates and recomputes edges', () => {
		const r = VirtualDOMRect.fromRect({ x: 1, y: 2, width: 3, height: 4 });
		assert.equal(r.right, 4);
		assert.equal(r.bottom, 6);

		r.x = 5;
		r.y = 8;
		r.width = -2;
		r.height = 10;
		assert.equal(r.left, 3);
		assert.equal(r.right, 5);
		assert.equal(r.top, 8);
		assert.equal(r.bottom, 18);
	});
});
