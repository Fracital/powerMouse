import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadPacketBatch() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					MESSAGE_MAX,
					PacketBatch,
					ownBuffer,
				} from './src/transport/packetBatch.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('PacketBatch batches two pushed packets into one send and exports MESSAGE_MAX', async () => {
	const { MESSAGE_MAX, PacketBatch, ownBuffer } = await loadPacketBatch();

	assert.equal(MESSAGE_MAX, 1024 * 1024);

	const batches = [];
	const batch = new PacketBatch((items) => batches.push(items));
	const a = new ArrayBuffer(12);
	const b = new ArrayBuffer(20);
	batch.push(a);
	batch.push(b);
	assert.equal(batches.length, 0);

	batch.flush();
	assert.equal(batches.length, 1);
	assert.equal(batches[0].length, 2);
	assert.equal(batches[0][0], a);
	assert.equal(batches[0][1], b);

	// Empty flush is a no-op
	batch.flush();
	assert.equal(batches.length, 1);

	// ownBuffer returns full owner buffer unchanged and copies a subarray view
	const full = new Uint8Array([1, 2, 3, 4]);
	assert.equal(ownBuffer(full), full.buffer);
	const slice = full.subarray(1, 3);
	const copy = ownBuffer(slice);
	assert.notEqual(copy, full.buffer);
	assert.deepEqual([...new Uint8Array(copy)], [2, 3]);
});
