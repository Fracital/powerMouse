import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadMutationRing() {
	const result = await esbuild.build({
		stdin: {
			contents: `export {
				MUTATION_OP,
				coalesceMutationBatch,
				encodeMutationBatch,
				decodeMutationBatch,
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

describe('src/vdom/MutationRing.ts behavioral', () => {
	test('coalesceMutationBatch drops blank attributes and collapses repeated keyed updates', async () => {
		const { MUTATION_OP, coalesceMutationBatch } = await loadMutationRing();

		assert.deepEqual(coalesceMutationBatch([]), []);
		assert.deepEqual(
			coalesceMutationBatch([
				{ op: MUTATION_OP.SET_ATTR, nodeId: 1, name: '   ', value: 'x' },
			]),
			[],
		);

		const coalesced = coalesceMutationBatch([
			{ op: MUTATION_OP.SET_ATTR, nodeId: 2, name: 'class', value: 'a' },
			{ op: MUTATION_OP.SET_ATTR, nodeId: 2, name: '   ', value: 'bad' },
			{ op: MUTATION_OP.SET_TEXT, nodeId: 3, text: 'old' },
			{ op: MUTATION_OP.SET_STYLE, nodeId: 2, name: 'color', value: 'red' },
			{ op: MUTATION_OP.SET_ATTR, nodeId: 2, name: 'class', value: 'b' },
			{ op: MUTATION_OP.SET_TEXT, nodeId: 3, text: 'new' },
			{ op: MUTATION_OP.SET_STYLE, nodeId: 2, name: 'color', value: 'blue' },
		]);

		assert.deepEqual(coalesced, [
			{ op: MUTATION_OP.SET_ATTR, nodeId: 2, name: 'class', value: 'b' },
			{ op: MUTATION_OP.SET_TEXT, nodeId: 3, text: 'new' },
			{ op: MUTATION_OP.SET_STYLE, nodeId: 2, name: 'color', value: 'blue' },
		]);
	});

	test('encodeMutationBatch and decodeMutationBatch round-trip commands and tolerate truncated buffers', async () => {
		const { MUTATION_OP, encodeMutationBatch, decodeMutationBatch } =
			await loadMutationRing();

		const batch = [
			{ op: MUTATION_OP.CREATE_EL, nodeId: 10, tagName: 'div' },
			{ op: MUTATION_OP.SET_ATTR, nodeId: 10, name: 'id', value: 'app' },
			{ op: MUTATION_OP.SET_TEXT, nodeId: 11, text: 'hello' },
		];
		const encoded = encodeMutationBatch(batch);
		assert.deepEqual(decodeMutationBatch(encoded), batch);

		assert.deepEqual(decodeMutationBatch(new Uint8Array([1, 2])), []);
		const truncated = new Uint8Array(encoded).subarray(0, 6);
		assert.deepEqual(decodeMutationBatch(truncated), []);
	});
});
