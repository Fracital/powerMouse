import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					MUTATION_OP,
					coalesceMutationBatch,
					encodeMutationBatch,
					decodeMutationBatch,
					LayoutGeometryCache,
				} from './src/vdom/MutationRing.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

test('coalesceMutationBatch deduplicates attr, text, and style updates and round-trips through batch codec', async () => {
	const {
		MUTATION_OP,
		coalesceMutationBatch,
		encodeMutationBatch,
		decodeMutationBatch,
	} = await loadModule();

	assert.deepEqual(
		coalesceMutationBatch([
			{ op: MUTATION_OP.SET_ATTR, nodeId: 1, name: '   ', value: 'x' },
		]),
		[],
	);

	const out = coalesceMutationBatch([
		{ op: MUTATION_OP.SET_ATTR, nodeId: 1, name: 'class', value: 'a' },
		{ op: MUTATION_OP.SET_TEXT, nodeId: 2, text: 'first' },
		{ op: MUTATION_OP.SET_STYLE, nodeId: 1, name: 'color', value: 'red' },
		{ op: MUTATION_OP.SET_ATTR, nodeId: 1, name: ' ', value: 'ignored' },
		{ op: MUTATION_OP.SET_ATTR, nodeId: 1, name: 'class', value: 'b' },
		{ op: MUTATION_OP.SET_TEXT, nodeId: 2, text: 'second' },
		{ op: MUTATION_OP.SET_STYLE, nodeId: 1, name: 'color', value: 'blue' },
	]);

	assert.deepEqual(out, [
		{ op: MUTATION_OP.SET_ATTR, nodeId: 1, name: 'class', value: 'b' },
		{ op: MUTATION_OP.SET_TEXT, nodeId: 2, text: 'second' },
		{ op: MUTATION_OP.SET_STYLE, nodeId: 1, name: 'color', value: 'blue' },
	]);

	const decoded = decodeMutationBatch(encodeMutationBatch(out));
	assert.deepEqual(decoded, out);
});

test('LayoutGeometryCache stores, validates, clears, and bounds overflow entries', async () => {
	const { LayoutGeometryCache } = await loadModule();
	const cache = new LayoutGeometryCache({
		maxNodes: 64,
		maxOverflowEntries: 2,
		useSharedArrayBuffer: false,
	});
	const sample = {
		x: 10,
		y: 20,
		width: 100,
		height: 50,
		scrollTop: 5,
		scrollLeft: 2,
	};

	assert.equal(cache.writeGeometry(-1, sample), false);
	assert.equal(cache.writeGeometry(1.5, sample), false);
	assert.equal(cache.writeGeometry(NaN, sample), false);
	assert.equal(cache.readGeometry(3), null);

	assert.equal(cache.writeGeometry(3, sample), true);
	assert.deepEqual(cache.readGeometry(3), sample);
	cache.clearGeometry(3);
	assert.equal(cache.readGeometry(3), null);

	assert.equal(cache.writeGeometry(100, sample), true);
	assert.equal(cache.writeGeometry(101, { ...sample, x: 20 }), true);
	assert.equal(cache.writeGeometry(102, { ...sample, x: 30 }), true);
	assert.equal(cache.readGeometry(100), null);
	assert.equal(cache.readGeometry(101).x, 20);
	assert.equal(cache.readGeometry(102).x, 30);

	cache.clearOverflow();
	assert.equal(cache.readGeometry(101), null);
	assert.equal(cache.readGeometry(102), null);
});
