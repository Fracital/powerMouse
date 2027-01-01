import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadWsHandoff() {
	const out = await esbuild.build({
		entryPoints: [path.resolve('src/vdom/wsHandoff.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = out.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`
	);
}

test('HandoffWireStreamDecoder handles empty chunks, fragmentation, coalesced frames, and max-size guard', async () => {
	const {
		encodeHandoffWireFrame,
		HandoffWireStreamDecoder,
		WS_HANDOFF_OP_TEXT,
		WS_HANDOFF_OP_BINARY,
		WS_HANDOFF_OP_PING,
	} = await loadWsHandoff();

	const decoder = new HandoffWireStreamDecoder();
	assert.deepEqual(decoder.push(new Uint8Array(0)), []);

	const f1 = new Uint8Array(
		encodeHandoffWireFrame(
			WS_HANDOFF_OP_TEXT,
			new TextEncoder().encode('hello'),
		),
	);
	const f2 = new Uint8Array(
		encodeHandoffWireFrame(WS_HANDOFF_OP_PING, new Uint8Array(0)),
	);
	const f3 = new Uint8Array(
		encodeHandoffWireFrame(
			WS_HANDOFF_OP_BINARY,
			new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
		),
	);

	// Coalesce all three frames and feed byte-by-byte.
	const combined = new Uint8Array(f1.length + f2.length + f3.length);
	combined.set(f1, 0);
	combined.set(f2, f1.length);
	combined.set(f3, f1.length + f2.length);

	const out = [];
	for (let i = 0; i < combined.length; i++) {
		out.push(...decoder.push(combined.subarray(i, i + 1)));
	}
	assert.equal(out.length, 3);
	assert.equal(out[0].opcode, WS_HANDOFF_OP_TEXT);
	assert.equal(new TextDecoder().decode(out[0].payload), 'hello');
	assert.equal(out[1].opcode, WS_HANDOFF_OP_PING);
	assert.equal(out[1].payload.byteLength, 0);
	assert.equal(out[2].opcode, WS_HANDOFF_OP_BINARY);
	assert.deepEqual([...out[2].payload], [0xde, 0xad, 0xbe, 0xef]);

	// Coalesced push decodes all frames in one call.
	const batch = decoder.push(combined);
	assert.equal(batch.length, 3);

	// Oversized header throws RangeError.
	const bad = new Uint8Array([WS_HANDOFF_OP_BINARY, 1, 0, 0x40, 0]);
	assert.throws(() => new HandoffWireStreamDecoder().push(bad), RangeError);
});

test('encodeClosePayload and decodeClosePayload round-trip codes, UTF-8 reasons, and short payloads', async () => {
	const { encodeClosePayload, decodeClosePayload } = await loadWsHandoff();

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
	assert.equal(noReason.byteLength, 2);
	assert.deepEqual(decodeClosePayload(noReason), { code: 1000, reason: '' });

	const utf8 = encodeClosePayload(1011, 'server error \u2603');
	assert.deepEqual(decodeClosePayload(utf8), {
		code: 1011,
		reason: 'server error \u2603',
	});
});
