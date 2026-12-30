import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tempDir;
let wire;

before(async () => {
	tempDir = mkdtempSync(join(tmpdir(), 'stomp-wire-bounds-'));
	const outFile = join(tempDir, 'wire.mjs');
	await esbuild.build({
		stdin: {
			contents: `export * from './src/vdom/WireProtocol.ts';`,
			resolveDir: resolve(dirname(fileURLToPath(import.meta.url)), '../..'),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		mainFields: ['module', 'main'],
		outfile: outFile,
	});
	wire = await import(pathToFileURL(outFile).href);
});

after(() => {
	if (tempDir) rmSync(tempDir, { recursive: true, force: true });
});

function makeFrame(opcode, body) {
	const buf = new Uint8Array(wire.WIRE_HEADER_BYTES + body.length);
	buf[0] = wire.WIRE_MAGIC_0;
	buf[1] = wire.WIRE_MAGIC_1;
	buf[2] = wire.WIRE_VERSION;
	buf[3] = 0;
	buf[4] = opcode;
	buf[5] = 0;
	buf[6] = 0;
	buf[7] = 0;
	buf[8] = body.length & 0xff;
	buf[9] = (body.length >>> 8) & 0xff;
	buf[10] = (body.length >>> 16) & 0xff;
	buf[11] = (body.length >>> 24) & 0xff;
	buf.set(body, wire.WIRE_HEADER_BYTES);
	return buf;
}

test('WireProtocol rejects overflowing 5-byte varuints and truncated array/object lengths', () => {
	// TAG.STRING (0x06) with overflowing 5-byte varuint (0x10 in 5th byte exceeds u32).
	const overflowFrame = makeFrame(
		wire.WIRE_OP.CUSTOM,
		[0x06, 0x80, 0x80, 0x80, 0x80, 0x10],
	);
	assert.throws(() => wire.decodeWireFrame(overflowFrame), /varint overflow/);

	// TAG.STRING (0x06) with continuation bit set on 5th byte.
	const contFrame = makeFrame(
		wire.WIRE_OP.CUSTOM,
		[0x06, 0x80, 0x80, 0x80, 0x80, 0x81, 0x01],
	);
	assert.throws(() => wire.decodeWireFrame(contFrame), /varint overflow/);

	// TAG.ARRAY (0x09) claiming 0x0fffffff elements with zero bytes remaining.
	const arrayFrame = makeFrame(
		wire.WIRE_OP.CUSTOM,
		[0x09, 0xff, 0xff, 0xff, 0x7f],
	);
	assert.throws(() => wire.decodeWireFrame(arrayFrame), /truncated array/);

	// TAG.OBJECT (0x0a) claiming 2 entries with only 1 byte remaining.
	const objFrame = makeFrame(wire.WIRE_OP.CUSTOM, [0x0a, 0x02, 0x01]);
	assert.throws(() => wire.decodeWireFrame(objFrame), /truncated object/);

	// Valid round-trip still works.
	const encoded = wire.encodeWireFrame(wire.WIRE_OP.CUSTOM, {
		arr: [1, 'ok', true],
		n: -42,
	});
	const decoded = wire.decodeWireFrame(encoded);
	assert.deepEqual(decoded.payload, { arr: [1, 'ok', true], n: -42 });
});
