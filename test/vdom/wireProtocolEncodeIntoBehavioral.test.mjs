import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadWireProtocol() {
	const built = await esbuild.build({
		stdin: {
			contents: `export {
				WIRE_OP,
				decodeWireFrame,
				encodeWireFrame,
			} from './src/vdom/WireProtocol.ts';`,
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

test('writeStringInterned encodeInto fast path preserves exact bytes across varuint boundaries, CJK, and emoji', async () => {
	const { WIRE_OP, decodeWireFrame, encodeWireFrame } =
		await loadWireProtocol();

	const samples = [
		// Right around 1-byte/2-byte varuint boundary (127/128 bytes)
		'a'.repeat(49),
		'a'.repeat(127),
		'a'.repeat(128),
		// Multi-byte UTF-8 where UTF-16 length * 3 < 0x4000 vs actual < 0x80
		'\u00e9'.repeat(50),
		'\u4e2d'.repeat(60),
		'\u{1f600}'.repeat(50),
		// 2-byte/3-byte varuint boundary (~16384 bytes)
		'x'.repeat(5500),
		'y'.repeat(16383),
		'z'.repeat(16384),
		'mixed \u00e9 \u4e2d \u{1f600} '.repeat(300),
		// Repeated internable long string (>48 chars)
		'repeatable-key-'.repeat(8),
	];

	for (const s of samples) {
		const frame = decodeWireFrame(
			encodeWireFrame(WIRE_OP.EVENT, s, { compress: false }),
		);
		assert.equal(frame.payload, s, `mismatch for len=${s.length}`);
	}

	// Tuple with repeated string exercises interning ref alongside encodeInto path.
	const rep = 'repeatable-key-'.repeat(8);
	const pair = decodeWireFrame(
		encodeWireFrame(WIRE_OP.EVENT, [rep, rep], { compress: false }),
	);
	assert.deepEqual(pair.payload, [rep, rep]);
});
