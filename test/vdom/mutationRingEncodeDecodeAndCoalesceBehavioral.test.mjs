import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadMutationRing() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/vdom/MutationRing.ts')],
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

test('encodeMutationBatch and decodeMutationBatch coalesce last-write-wins and roundtrip long non-ASCII text', async () => {
	const { MUTATION_OP, encodeMutationBatch, decodeMutationBatch } =
		await loadMutationRing();

	// Empty batch
	assert.deepEqual(decodeMutationBatch(encodeMutationBatch([])), []);

	const longUnicode = '日本語テスト🚀'.repeat(20);
	const batch = [
		{ op: MUTATION_OP.CREATE_EL, nodeId: 1, tagName: 'div' },
		{ op: MUTATION_OP.SET_ATTR, nodeId: 1, name: 'class', value: 'a' },
		{ op: MUTATION_OP.SET_ATTR, nodeId: 1, name: 'class', value: 'b' },
		{ op: MUTATION_OP.SET_STYLE, nodeId: 1, name: 'color', value: 'red' },
		{ op: MUTATION_OP.SET_STYLE, nodeId: 1, name: 'color', value: 'blue' },
		{ op: MUTATION_OP.SET_TEXT, nodeId: 1, text: 'old' },
		{ op: MUTATION_OP.SET_TEXT, nodeId: 1, text: longUnicode },
		{ op: MUTATION_OP.SET_ATTR, nodeId: 1, name: 'id', value: 'main' },
		{ op: MUTATION_OP.CREATE_TEXT, nodeId: 2, text: 'hi' },
		{ op: MUTATION_OP.APPEND, parentId: 1, childId: 2 },
	];

	const decoded = decodeMutationBatch(encodeMutationBatch(batch));
	assert.equal(decoded.length, 7);
	assert.deepEqual(decoded[0], {
		op: MUTATION_OP.CREATE_EL,
		nodeId: 1,
		tagName: 'div',
	});
	assert.deepEqual(decoded[1], {
		op: MUTATION_OP.SET_ATTR,
		nodeId: 1,
		name: 'class',
		value: 'b',
	});
	assert.deepEqual(decoded[2], {
		op: MUTATION_OP.SET_STYLE,
		nodeId: 1,
		name: 'color',
		value: 'blue',
	});
	assert.deepEqual(decoded[3], {
		op: MUTATION_OP.SET_TEXT,
		nodeId: 1,
		text: longUnicode,
	});
	assert.deepEqual(decoded[4], {
		op: MUTATION_OP.SET_ATTR,
		nodeId: 1,
		name: 'id',
		value: 'main',
	});
	assert.deepEqual(decoded[5], {
		op: MUTATION_OP.CREATE_TEXT,
		nodeId: 2,
		text: 'hi',
	});
	assert.deepEqual(decoded[6], {
		op: MUTATION_OP.APPEND,
		parentId: 1,
		childId: 2,
	});
});

test('coalesceMutationBatch collapses SET/REMOVE sequences, drops blank attr names, and respects barriers', async () => {
	const { MUTATION_OP, coalesceMutationBatch } = await loadMutationRing();

	// SET -> REMOVE
	assert.deepEqual(
		coalesceMutationBatch([
			{ op: MUTATION_OP.SET_ATTR, nodeId: 1, name: 'x', value: '1' },
			{ op: MUTATION_OP.REMOVE_ATTR, nodeId: 1, name: 'x' },
		]),
		[{ op: MUTATION_OP.REMOVE_ATTR, nodeId: 1, name: 'x' }],
	);

	// REMOVE -> SET
	assert.deepEqual(
		coalesceMutationBatch([
			{ op: MUTATION_OP.REMOVE_ATTR, nodeId: 1, name: 'x' },
			{ op: MUTATION_OP.SET_ATTR, nodeId: 1, name: 'x', value: '2' },
		]),
		[{ op: MUTATION_OP.SET_ATTR, nodeId: 1, name: 'x', value: '2' }],
	);

	// SET -> REMOVE -> SET
	assert.deepEqual(
		coalesceMutationBatch([
			{ op: MUTATION_OP.SET_ATTR, nodeId: 1, name: 'x', value: '1' },
			{ op: MUTATION_OP.REMOVE_ATTR, nodeId: 1, name: 'x' },
			{ op: MUTATION_OP.SET_ATTR, nodeId: 1, name: 'x', value: '3' },
		]),
		[{ op: MUTATION_OP.SET_ATTR, nodeId: 1, name: 'x', value: '3' }],
	);

	// Blank attr names filtered out
	assert.deepEqual(
		coalesceMutationBatch([
			{ op: MUTATION_OP.SET_ATTR, nodeId: 1, name: '', value: 'v' },
			{ op: MUTATION_OP.SET_ATTR, nodeId: 1, name: '   ', value: 'v' },
			{ op: MUTATION_OP.REMOVE_ATTR, nodeId: 1, name: '\t' },
			{ op: MUTATION_OP.SET_ATTR, nodeId: 1, name: 'ok', value: 'yes' },
		]),
		[{ op: MUTATION_OP.SET_ATTR, nodeId: 1, name: 'ok', value: 'yes' }],
	);

	// Structural barrier preserves writes on both sides
	const barred = coalesceMutationBatch([
		{ op: MUTATION_OP.SET_TEXT, nodeId: 1, text: 'before' },
		{ op: MUTATION_OP.APPEND, parentId: 1, childId: 2 },
		{ op: MUTATION_OP.SET_TEXT, nodeId: 1, text: 'after' },
	]);
	assert.equal(barred.length, 3);
	assert.equal(barred[0].text, 'before');
	assert.equal(barred[2].text, 'after');
});
