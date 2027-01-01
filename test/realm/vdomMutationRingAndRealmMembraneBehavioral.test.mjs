import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../..');

function loadTs(relPath) {
	const result = esbuild.buildSync({
		entryPoints: [path.join(root, relPath)],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
	});
	const mod = { exports: {} };
	new Function('require', 'module', 'exports', result.outputFiles[0].text)(
		require,
		mod,
		mod.exports,
	);
	return mod.exports;
}

test('MutationRing coalesces attr/text updates and round-trips encoded batches', () => {
	const {
		MUTATION_OP,
		coalesceMutationBatch,
		decodeMutationBatch,
		encodeMutationBatch,
	} = loadTs('src/vdom/MutationRing.ts');

	const input = [
		{ op: MUTATION_OP.SET_ATTR, nodeId: 10, name: 'class', value: 'a' },
		{ op: MUTATION_OP.SET_ATTR, nodeId: 10, name: 'class', value: 'b' },
		{ op: MUTATION_OP.SET_ATTR, nodeId: 10, name: '  ', value: 'drop' },
		{ op: MUTATION_OP.SET_TEXT, nodeId: 11, text: 'first' },
		{ op: MUTATION_OP.SET_TEXT, nodeId: 11, text: 'second' },
	];

	const coalesced = coalesceMutationBatch(input);
	assert.equal(coalesced.length, 2);
	assert.deepEqual(coalesced[0], {
		op: MUTATION_OP.SET_ATTR,
		nodeId: 10,
		name: 'class',
		value: 'b',
	});
	assert.deepEqual(coalesced[1], {
		op: MUTATION_OP.SET_TEXT,
		nodeId: 11,
		text: 'second',
	});

	const encoded = encodeMutationBatch(coalesced);
	const decoded = decodeMutationBatch(encoded);
	assert.deepEqual(decoded, coalesced);
});

test('CallableMembrane enforces primitive boundary, safe error extraction, and dispose', () => {
	const {
		CallableMembrane,
		createHostMembraneAdapter,
		extractSafeErrorMessage,
		isBoundaryPrimitive,
	} = loadTs('src/realm/membrane.ts');

	assert.equal(isBoundaryPrimitive(undefined), true);
	assert.equal(isBoundaryPrimitive(null), true);
	assert.equal(isBoundaryPrimitive('ok'), true);
	assert.equal(isBoundaryPrimitive(42), true);
	assert.equal(isBoundaryPrimitive(true), true);
	assert.equal(isBoundaryPrimitive({}), false);

	const trapErr = Object.create(null);
	Object.defineProperty(trapErr, 'message', {
		get() {
			throw new Error('trap');
		},
	});
	assert.equal(typeof extractSafeErrorMessage(trapErr), 'string');
	assert.equal(extractSafeErrorMessage(new Error('boom')), 'Error: boom');

	const host = createHostMembraneAdapter('host');
	const guest = createHostMembraneAdapter('guest');
	const membrane = new CallableMembrane(host, guest);

	const wrapped = membrane.wrapForRealm((a, b) => a + b);
	assert.equal(wrapped(2, 3), 5);
	assert.throws(() => wrapped({ bad: true }, 1), TypeError);

	membrane.dispose();
	assert.throws(() => wrapped(1, 2));
});
