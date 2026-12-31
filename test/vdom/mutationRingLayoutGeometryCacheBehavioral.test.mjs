import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { LayoutGeometryCache } from './src/vdom/MutationRing.ts';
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

const { LayoutGeometryCache } = mod;

describe('src/vdom/MutationRing.ts LayoutGeometryCache behavioral', () => {
	test('round-trips geometry in ArrayBuffer mode, validates nodeId, and clears entries', () => {
		const cache = new LayoutGeometryCache({
			maxNodes: 64,
			useSharedArrayBuffer: false,
		});
		assert.equal(cache.isShared, false);
		assert.equal(cache.readGeometry(1), null);

		const geom = {
			x: 10.5,
			y: 20.25,
			width: 300,
			height: 120,
			scrollTop: 12,
			scrollLeft: 4,
		};
		assert.equal(cache.writeGeometry(-1, geom), false);
		assert.equal(cache.writeGeometry(1.5, geom), false);
		assert.equal(cache.writeGeometry(Number.NaN, geom), false);
		assert.equal(cache.readGeometry(-1), null);

		assert.equal(cache.writeGeometry(3, geom), true);
		assert.deepEqual(cache.readGeometry(3), geom);

		cache.clearGeometry(3);
		assert.equal(cache.readGeometry(3), null);
	});

	test('shares geometry across SharedArrayBuffer views via seqlock', () => {
		const writer = new LayoutGeometryCache({
			maxNodes: 64,
			useSharedArrayBuffer: true,
		});
		assert.equal(writer.isShared, true);
		const reader = new LayoutGeometryCache({ buffer: writer.buffer });
		assert.equal(reader.isShared, true);
		assert.equal(reader.maxNodes, writer.maxNodes);

		const geom = {
			x: 5,
			y: 6,
			width: 70,
			height: 80,
			scrollTop: 1,
			scrollLeft: 2,
		};
		assert.equal(writer.writeGeometry(7, geom), true);
		assert.deepEqual(reader.readGeometry(7), geom);
		writer.clearGeometry(7);
		assert.equal(reader.readGeometry(7), null);
	});

	test('bounds overflow map for nodeIds >= maxNodes and respects maxOverflowEntries === 0', () => {
		const disabled = new LayoutGeometryCache({
			maxNodes: 64,
			maxOverflowEntries: 0,
			useSharedArrayBuffer: false,
		});
		const g = {
			x: 0,
			y: 0,
			width: 10,
			height: 10,
			scrollTop: 0,
			scrollLeft: 0,
		};
		assert.equal(disabled.writeGeometry(100, g), false);

		const cache = new LayoutGeometryCache({
			maxNodes: 64,
			maxOverflowEntries: 2,
			useSharedArrayBuffer: false,
		});
		assert.equal(cache.writeGeometry(100, { ...g, x: 1 }), true);
		assert.equal(cache.writeGeometry(101, { ...g, x: 2 }), true);
		assert.equal(cache.writeGeometry(102, { ...g, x: 3 }), true);
		assert.equal(cache.readGeometry(100), null);
		assert.equal(cache.readGeometry(101).x, 2);
		assert.equal(cache.readGeometry(102).x, 3);
	});
});
