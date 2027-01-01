import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const built = await esbuild.build({
		stdin: {
			contents: `
				export {
					MUTATION_OP,
					MutationRing,
					coalesceMutationBatch,
					decodeMutationBatch,
					encodeMutationBatch,
				} from './src/vdom/MutationRing.ts';
				export {
					HandoffWireStreamDecoder,
					WS_HANDOFF_OP_CLOSE,
					WS_HANDOFF_OP_TEXT,
					decodeClosePayload,
					encodeClosePayload,
					encodeHandoffWireFrame,
				} from './src/vdom/wsHandoff.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('MutationRing coalesces, roundtrips batches with emoji, and drops oversized SAB commands', async () => {
	const {
		MUTATION_OP,
		MutationRing,
		coalesceMutationBatch,
		decodeMutationBatch,
		encodeMutationBatch,
	} = await loadModules();

	const cmds = [
		{ op: MUTATION_OP.CREATE_EL, nodeId: 1, tagName: 'div' },
		{ op: MUTATION_OP.SET_ATTR, nodeId: 1, name: 'data-a', value: '1' },
		{ op: MUTATION_OP.SET_ATTR, nodeId: 1, name: 'data-a', value: '2' },
		{ op: MUTATION_OP.SET_TEXT, nodeId: 1, text: 'old' },
		{ op: MUTATION_OP.SET_TEXT, nodeId: 1, text: 'new \u{1f600}' },
		{ op: MUTATION_OP.APPEND, parentId: 0, childId: 1 },
		{ op: MUTATION_OP.SET_ATTR, nodeId: 1, name: 'data-a', value: '3' },
		{ op: MUTATION_OP.SET_STYLE, nodeId: 1, name: 'color', value: 'red' },
	];

	const coalesced = coalesceMutationBatch(cmds);
	// Redundant writes before APPEND collapse; APPEND boundary preserves later SET_ATTR.
	assert.equal(coalesced.length, 6);
	assert.equal(coalesced[1].value, '2');
	assert.equal(coalesced[2].text, 'new \u{1f600}');
	assert.equal(coalesced[3].op, MUTATION_OP.APPEND);
	assert.equal(coalesced[4].value, '3');

	const encoded = encodeMutationBatch(coalesced);
	const decoded = decodeMutationBatch(encoded);
	assert.deepEqual(decoded, coalesced);

	// SAB mode accepts small commands and drops oversized ones.
	const sab = new SharedArrayBuffer(128);
	const ring = new MutationRing({ sharedBuffer: sab });
	assert.equal(ring.mode, 'sab');
	assert.equal(
		ring.push({ op: MUTATION_OP.CREATE_EL, nodeId: 2, tagName: 'span' }),
		true,
	);
	assert.equal(
		ring.push({
			op: MUTATION_OP.SET_TEXT,
			nodeId: 2,
			text: 'x'.repeat(200),
		}),
		false,
	);
	assert.equal(ring.droppedCount, 1);
	const drained = ring.drain();
	assert.equal(drained.length, 1);
	assert.equal(drained[0].op, MUTATION_OP.CREATE_EL);
});

test('wsHandoff wire decoder reassembles split frames, roundtrips close payloads, and rejects >4MiB frames', async () => {
	const {
		HandoffWireStreamDecoder,
		WS_HANDOFF_OP_CLOSE,
		WS_HANDOFF_OP_TEXT,
		decodeClosePayload,
		encodeClosePayload,
		encodeHandoffWireFrame,
	} = await loadModules();

	const payload = new TextEncoder().encode('hello handoff');
	const frame = new Uint8Array(
		encodeHandoffWireFrame(WS_HANDOFF_OP_TEXT, payload),
	);
	const decoder = new HandoffWireStreamDecoder();

	// Split mid-header and mid-payload.
	assert.deepEqual(decoder.push(frame.subarray(0, 3)), []);
	assert.deepEqual(decoder.push(frame.subarray(3, 8)), []);
	const out = decoder.push(frame.subarray(8));
	assert.equal(out.length, 1);
	assert.equal(out[0].opcode, WS_HANDOFF_OP_TEXT);
	assert.deepEqual(out[0].payload, payload);

	// Close payload roundtrip and empty default 1005.
	assert.deepEqual(decodeClosePayload(new Uint8Array(0)), {
		code: 1005,
		reason: '',
	});
	assert.deepEqual(decodeClosePayload(encodeClosePayload(1000, 'bye')), {
		code: 1000,
		reason: 'bye',
	});

	// Oversized (>4 MiB) length header throws RangeError.
	const bad = new Uint8Array(5);
	bad[0] = WS_HANDOFF_OP_CLOSE;
	new DataView(bad.buffer).setUint32(1, 5 * 1024 * 1024, true);
	assert.throws(() => new HandoffWireStreamDecoder().push(bad), RangeError);
});
