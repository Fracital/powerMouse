import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadMutationRing() {
	const result = await esbuild.build({
		stdin: {
			contents: `export {
				MUTATION_OP,
				MutationRing,
				LayoutGeometryCache,
			} from './src/vdom/MutationRing.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(result.outputFiles[0].text).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

describe('src/vdom/MutationRing.ts classes behavioral', () => {
	test('MutationRing pushes, drains, and coalesces in both transfer and SharedArrayBuffer modes', async () => {
		const { MUTATION_OP, MutationRing } = await loadMutationRing();

		assert.throws(
			() => new MutationRing({ sharedBuffer: new SharedArrayBuffer(8) }),
			RangeError,
		);

		const transfer = new MutationRing({ useSharedArrayBuffer: false });
		assert.equal(transfer.mode, 'transfer');
		assert.equal(
			transfer.push({
				op: MUTATION_OP.SET_ATTR,
				nodeId: 1,
				name: ' ',
				value: 'drop',
			}),
			true,
		);
		assert.equal(
			transfer.push({
				op: MUTATION_OP.SET_TEXT,
				nodeId: 2,
				text: 'first',
			}),
			true,
		);
		assert.equal(
			transfer.push({
				op: MUTATION_OP.SET_TEXT,
				nodeId: 2,
				text: 'second',
			}),
			true,
		);
		assert.equal(transfer.pendingBytes > 0, true);
		assert.deepEqual(transfer.drain(), [
			{ op: MUTATION_OP.SET_TEXT, nodeId: 2, text: 'second' },
		]);
		assert.equal(transfer.pendingBytes, 0);

		const sab = new MutationRing({
			useSharedArrayBuffer: true,
			capacityBytes: 2048,
		});
		assert.equal(sab.mode, 'sab');
		assert.equal(
			sab.push({ op: MUTATION_OP.CREATE_EL, nodeId: 5, tagName: 'span' }),
			true,
		);
		const reader = new MutationRing({ sharedBuffer: sab.sharedBuffer });
		assert.deepEqual(reader.drain(), [
			{ op: MUTATION_OP.CREATE_EL, nodeId: 5, tagName: 'span' },
		]);
	});

	test('LayoutGeometryCache writes, reads, clears, and evicts overflow entries', async () => {
		const { LayoutGeometryCache } = await loadMutationRing();
		const cache = new LayoutGeometryCache({
			maxNodes: 64,
			maxOverflowEntries: 1,
			useSharedArrayBuffer: false,
		});
		const geom = {
			x: 1,
			y: 2,
			width: 100,
			height: 50,
			scrollTop: 10,
			scrollLeft: 0,
		};

		assert.equal(cache.writeGeometry(-1, geom), false);
		assert.equal(cache.writeGeometry(1.5, geom), false);
		assert.equal(cache.writeGeometry(3, geom), true);
		assert.deepEqual(cache.readGeometry(3), geom);
		cache.clearGeometry(3);
		assert.equal(cache.readGeometry(3), null);

		// Overflow eviction keeps only the newest entry when maxOverflowEntries === 1.
		assert.equal(cache.writeGeometry(200, geom), true);
		assert.equal(cache.writeGeometry(201, { ...geom, width: 200 }), true);
		assert.equal(cache.readGeometry(200), null);
		assert.equal(cache.readGeometry(201).width, 200);
		cache.clearOverflow();
		assert.equal(cache.readGeometry(201), null);
	});
});
