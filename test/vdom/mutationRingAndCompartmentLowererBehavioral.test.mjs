import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tmpDir;
let mrMod;
let clMod;

before(async () => {
	tmpDir = mkdtempSync(join(tmpdir(), 'stomp-e1181-'));
	const mrOut = join(tmpDir, 'MutationRing.mjs');
	const clOut = join(tmpDir, 'compartmentLowerer.mjs');
	await Promise.all([
		esbuild.build({
			entryPoints: ['src/vdom/MutationRing.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			target: 'node20',
			outfile: mrOut,
		}),
		esbuild.build({
			entryPoints: ['src/realm/compartmentLowerer.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			target: 'node20',
			outfile: clOut,
		}),
	]);
	mrMod = await import(pathToFileURL(mrOut).href);
	clMod = await import(pathToFileURL(clOut).href);
});

after(() => {
	if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

it('MutationRing coalesces, roundtrips non-ASCII attrs, and rejects truncated/unknown commands', () => {
	const OP = mrMod.MUTATION_OP;
	const batch = [
		{ op: OP.SET_ATTR, nodeId: 1, name: '', value: 'ignored' },
		{ op: OP.SET_ATTR, nodeId: 1, name: 'class', value: 'old' },
		{ op: OP.SET_ATTR, nodeId: 1, name: 'class', value: 'new' },
		{ op: OP.SET_STYLE, nodeId: 1, name: 'color', value: 'red' },
		{ op: OP.SET_STYLE, nodeId: 1, name: 'color', value: 'blue' },
		{ op: OP.SET_TEXT, nodeId: 2, value: 'first' },
		{ op: OP.SET_TEXT, nodeId: 2, value: 'second' },
		{ op: OP.APPEND, parentId: 1, childId: 2 },
		{ op: OP.SET_ATTR, nodeId: 1, name: 'class', value: 'after-append' },
	];
	const coalesced = mrMod.coalesceMutationBatch(batch);
	assert.equal(coalesced.length, 5);
	assert.deepEqual(coalesced[0], {
		op: OP.SET_ATTR,
		nodeId: 1,
		name: 'class',
		value: 'new',
	});
	assert.deepEqual(coalesced[1], {
		op: OP.SET_STYLE,
		nodeId: 1,
		name: 'color',
		value: 'blue',
	});
	assert.deepEqual(coalesced[2], {
		op: OP.SET_TEXT,
		nodeId: 2,
		value: 'second',
	});
	assert.deepEqual(coalesced[3], { op: OP.APPEND, parentId: 1, childId: 2 });
	assert.deepEqual(coalesced[4], {
		op: OP.SET_ATTR,
		nodeId: 1,
		name: 'class',
		value: 'after-append',
	});

	const longUnicodeName = `data-${'x'.repeat(50)}-\u4e2d`;
	const longUnicodeVal = `v-${'y'.repeat(60)}-\uD83D\uDE00`;
	const unicodeBatch = [
		{
			op: OP.SET_ATTR,
			nodeId: 7,
			name: longUnicodeName,
			value: longUnicodeVal,
		},
	];
	const encoded = mrMod.encodeMutationBatch(unicodeBatch);
	const decoded = mrMod.decodeMutationBatch(encoded);
	assert.deepEqual(decoded, unicodeBatch);

	assert.throws(
		() => mrMod.decodeMutationCommand(new Uint8Array([OP.SET_ATTR, 0])),
		RangeError,
	);
	assert.throws(
		() => mrMod.decodeMutationCommand(new Uint8Array([255, 0, 0, 0])),
		RangeError,
	);
});

it('compartmentLowerer.lowerCompartmentScript prelowers scripts and returns cached results deterministically', () => {
	const src = 'const x = globalThis.answer ?? 42; console.log(x);';
	const r1 = clMod.lowerCompartmentScript(src);
	const r2 = clMod.lowerCompartmentScript(src);
	assert.equal(r1.prelowered, true);
	assert.equal(r1.code, r2.code);
});
