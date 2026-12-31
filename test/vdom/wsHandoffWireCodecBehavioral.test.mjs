import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					WS_HANDOFF_OP_TEXT,
					WS_HANDOFF_OP_BINARY,
					encodeHandoffWireFrame,
					encodeClosePayload,
					decodeClosePayload,
					HandoffWireStreamDecoder,
				} from './src/vdom/wsHandoff.ts';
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

test('HandoffWireStreamDecoder reassembles split frames and rejects oversized lengths', async () => {
	const {
		WS_HANDOFF_OP_TEXT,
		WS_HANDOFF_OP_BINARY,
		encodeHandoffWireFrame,
		HandoffWireStreamDecoder,
	} = await loadModule();
	const decoder = new HandoffWireStreamDecoder();

	const f1 = new Uint8Array(
		encodeHandoffWireFrame(WS_HANDOFF_OP_TEXT, new TextEncoder().encode('hi')),
	);
	const f2 = new Uint8Array(
		encodeHandoffWireFrame(
			WS_HANDOFF_OP_BINARY,
			new Uint8Array([0x01, 0x02, 0x03]),
		),
	);
	const combined = new Uint8Array(f1.length + f2.length);
	combined.set(f1, 0);
	combined.set(f2, f1.length);

	assert.deepEqual(decoder.push(new Uint8Array(0)), []);
	// Split right inside the first 5-byte header.
	assert.deepEqual(decoder.push(combined.subarray(0, 3)), []);
	// Complete first frame and start second frame.
	const firstOut = decoder.push(combined.subarray(3, f1.length + 6));
	assert.equal(firstOut.length, 1);
	assert.equal(firstOut[0].opcode, WS_HANDOFF_OP_TEXT);
	assert.equal(new TextDecoder().decode(firstOut[0].payload), 'hi');
	// Finish second frame.
	const secondOut = decoder.push(combined.subarray(f1.length + 6));
	assert.equal(secondOut.length, 1);
	assert.equal(secondOut[0].opcode, WS_HANDOFF_OP_BINARY);
	assert.deepEqual(secondOut[0].payload, new Uint8Array([0x01, 0x02, 0x03]));

	const bad = new Uint8Array(5);
	bad[0] = WS_HANDOFF_OP_BINARY;
	new DataView(bad.buffer).setUint32(1, 0x7fffffff, true);
	assert.throws(() => decoder.push(bad), RangeError);
});

test('encodeClosePayload and decodeClosePayload handle empty, short, and offset buffers', async () => {
	const { encodeClosePayload, decodeClosePayload } = await loadModule();

	assert.equal(encodeClosePayload(undefined).byteLength, 0);
	assert.deepEqual(decodeClosePayload(new Uint8Array(0)), {
		code: 1005,
		reason: '',
	});
	assert.deepEqual(decodeClosePayload(new Uint8Array([0x03])), {
		code: 1005,
		reason: '',
	});

	const noReason = encodeClosePayload(1000);
	assert.deepEqual(decodeClosePayload(noReason), { code: 1000, reason: '' });

	const encoded = encodeClosePayload(1008, 'policy');
	const padded = new Uint8Array(encoded.byteLength + 4);
	padded.set(encoded, 3);
	assert.deepEqual(
		decodeClosePayload(padded.subarray(3, 3 + encoded.byteLength)),
		{ code: 1008, reason: 'policy' },
	);
});
