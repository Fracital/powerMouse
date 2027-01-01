import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				PacketBatch,
				ownBuffer,
				wispFeed,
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

const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const { PacketBatch, ownBuffer, wispFeed } = mod;

describe('src/transport/packetBatch.ts edge cases', () => {
	test('PacketBatch flushes oversized single packet and preserves FIFO order across flushes', () => {
		const flushed = [];
		const batch = new PacketBatch(
			(parts) => {
				flushed.push(parts.map((p) => Array.from(p)));
			},
			{ max: 16 },
		);

		batch.push(new Uint8Array([1, 2, 3, 4]));
		batch.push(new Uint8Array([5, 6, 7, 8]));
		assert.equal(flushed.length, 0);

		// Oversized push flushes pending batch first, then sends itself cleanly.
		batch.push(new Uint8Array(20).fill(9));
		batch.flush();
		assert.ok(flushed.length >= 1);
		const flat = flushed.flat(2);
		assert.equal(flat.length, 28);
		assert.deepEqual(flat.slice(0, 8), [1, 2, 3, 4, 5, 6, 7, 8]);
		assert.equal(flat[27], 9);

		// Empty flush is a no-op.
		const count = flushed.length;
		batch.flush();
		assert.equal(flushed.length, count);
	});

	test('ownBuffer handles empty view and subview without aliasing backing buffer', () => {
		const empty = new Uint8Array(0);
		assert.equal(ownBuffer(empty).byteLength, 0);

		const backing = new Uint8Array([10, 20, 30, 40, 50]);
		const sub = backing.subarray(1, 4);
		const owned = ownBuffer(sub);
		assert.equal(owned.byteLength, 3);
		assert.notEqual(owned, backing.buffer);
		assert.deepEqual(Array.from(new Uint8Array(owned)), [20, 30, 40]);

		// Mutating original does not affect copied buffer.
		backing[2] = 99;
		assert.deepEqual(Array.from(new Uint8Array(owned)), [20, 30, 40]);
	});

	test('wispFeed defers CLOSE frame behind DATA for same stream and preserves order on flush', () => {
		const events = [];
		const feed = wispFeed((packet) => {
			events.push([packet[0], packet[1]]);
		});

		// DATA (type=2), streamId=1 (LE)
		const dataPkt = new Uint8Array([2, 1, 0, 0, 0, 65]);
		// CLOSE (type=4), streamId=1 (LE)
		const closePkt = new Uint8Array([4, 1, 0, 0, 0, 0]);
		// Short packet (<5B)
		const shortPkt = new Uint8Array([1, 2]);

		feed.push(dataPkt);
		feed.push(closePkt);
		feed.push(shortPkt);
		feed.flush();

		assert.deepEqual(events[0], [2, 1]);
		assert.equal(
			events.some((e) => e[0] === 4 && e[1] === 1),
			true,
		);
		assert.equal(
			events.some((e) => e[0] === 1 && e[1] === 2),
			true,
		);
		const dataIdx = events.findIndex((e) => e[0] === 2 && e[1] === 1);
		const closeIdx = events.findIndex((e) => e[0] === 4 && e[1] === 1);
		assert.ok(dataIdx < closeIdx);
	});
});
