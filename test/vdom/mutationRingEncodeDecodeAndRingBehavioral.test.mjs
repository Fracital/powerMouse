import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				MUTATION_OP,
				MutationRing,
				decodeMutationBatch,
				decodeMutationCommand,
				encodeMutationBatch,
				encodeMutationCommand,
			} from './src/vdom/MutationRing.ts';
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
	MUTATION_OP,
	MutationRing,
	decodeMutationBatch,
	decodeMutationCommand,
	encodeMutationBatch,
	encodeMutationCommand,
} = mod;

describe('src/vdom/MutationRing.ts encode/decode and MutationRing behavioral', () => {
	test('encodeMutationCommand/Batch round-trip commands and ignore truncated buffers', () => {
		const commands = [
			{ op: MUTATION_OP.CREATE_EL, nodeId: 1, tagName: 'div' },
			{ op: MUTATION_OP.CREATE_TEXT, nodeId: 2, text: 'hello' },
			{ op: MUTATION_OP.SET_ATTR, nodeId: 1, name: 'id', value: 'root' },
			{ op: MUTATION_OP.APPEND, parentId: 1, childId: 2 },
			{ op: MUTATION_OP.REMOVE_ATTR, nodeId: 1, name: 'id' },
			{ op: MUTATION_OP.REMOVE, parentId: 1, childId: 2 },
		];

		for (const cmd of commands) {
			const encoded = encodeMutationCommand(cmd);
			assert.deepEqual(decodeMutationCommand(encoded), cmd);
		}

		const batch = encodeMutationBatch(commands);
		assert.deepEqual(decodeMutationBatch(batch), commands);
		assert.deepEqual(decodeMutationBatch(new Uint8Array([1, 2])), []);

		const truncated = new Uint8Array(batch.slice(0, batch.byteLength - 2));
		assert.equal(decodeMutationBatch(truncated).length, commands.length - 1);
	});

	test('MutationRing supports transfer mode and SharedArrayBuffer producer/consumer mode', () => {
		const transferRing = new MutationRing({ useSharedArrayBuffer: false });
		assert.equal(transferRing.mode, 'transfer');
		assert.equal(transferRing.sharedBuffer, null);
		assert.equal(transferRing.pendingBytes, 0);

		transferRing.push({
			op: MUTATION_OP.SET_ATTR,
			nodeId: 1,
			name: '   ',
			value: 'ignored',
		});
		assert.equal(transferRing.pendingBytes, 0);

		const cmd = { op: MUTATION_OP.CREATE_EL, nodeId: 10, tagName: 'span' };
		assert.equal(transferRing.push(cmd), true);
		assert.ok(transferRing.pendingBytes > 0);
		assert.deepEqual(transferRing.drain(), [cmd]);
		assert.equal(transferRing.pendingBytes, 0);

		assert.throws(
			() => new MutationRing({ sharedBuffer: new SharedArrayBuffer(4) }),
			RangeError,
		);

		const producer = new MutationRing({
			useSharedArrayBuffer: true,
			capacityBytes: 1024,
		});
		assert.equal(producer.mode, 'sab');
		assert.ok(producer.sharedBuffer instanceof SharedArrayBuffer);
		const consumer = new MutationRing({ sharedBuffer: producer.sharedBuffer });

		assert.equal(producer.push(cmd), true);
		assert.ok(consumer.pendingBytes > 0);
		assert.deepEqual(consumer.drain(), [cmd]);
		assert.equal(consumer.pendingBytes, 0);
		assert.equal(producer.droppedCount, 0);
	});
});
