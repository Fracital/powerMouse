import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				maskAdblockSnapshot,
				maskAdblockSnapshotSync,
				unmaskAdblockSnapshot,
			} from './src/blocker/snapshotMask.ts';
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

const { maskAdblockSnapshot, maskAdblockSnapshotSync, unmaskAdblockSnapshot } =
	mod;

describe('src/blocker/snapshotMask.ts unmaskAdblockSnapshot behavioral', () => {
	test('round-trips gzipped masked snapshot and preserves unaligned lengths', async () => {
		const raw = new Uint8Array(1024 * 64 + 3);
		for (let i = 0; i < raw.length; i++) raw[i] = (i * 31) & 0xff;
		const gzipped = await maskAdblockSnapshot(raw);
		const out = await unmaskAdblockSnapshot(gzipped);
		assert.deepEqual(out, raw);
	});

	test('unmasks raw masked bytes without mutating caller buffer and passes plain bytes through', async () => {
		const raw = new Uint8Array([1, 2, 3, 4, 5, 6, 7]);
		const masked = maskAdblockSnapshotSync(raw);
		const snapshot = masked.slice();
		const out = await unmaskAdblockSnapshot(masked);
		assert.deepEqual(out, raw);
		assert.deepEqual(masked, snapshot);

		const plain = new Uint8Array([9, 8, 7]);
		assert.equal(await unmaskAdblockSnapshot(plain), plain);
	});
});
