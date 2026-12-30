import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadWebPlatform() {
	const result = await esbuild.build({
		stdin: {
			contents: `export {
				VirtualTextEncoder,
				VirtualTextDecoder,
			} from './src/realm/mdnWebPlatform.ts';`,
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

describe('src/realm/mdnWebPlatform.ts TextEncoder and TextDecoder behavioral', () => {
	test('VirtualTextEncoder encodes UTF-8 and handles encodeInto boundaries and surrogates', async () => {
		const { VirtualTextEncoder } = await loadWebPlatform();
		const enc = new VirtualTextEncoder();
		assert.equal(enc.encoding, 'utf-8');

		const emoji = '\uD83D\uDE00'; // U+1F600 (4 bytes)
		const encoded = enc.encode(`A\u00e9\u20ac${emoji}`);
		assert.deepEqual(
			[...encoded],
			[0x41, 0xc3, 0xa9, 0xe2, 0x82, 0xac, 0xf0, 0x9f, 0x98, 0x80],
		);

		// Truncate right before a 4-byte surrogate pair.
		const dest = new Uint8Array(4);
		const res = enc.encodeInto(`A${emoji}`, dest);
		assert.deepEqual(res, { read: 1, written: 1 });
		assert.equal(dest[0], 0x41);

		// Lone high and low surrogates become U+FFFD (EF BF BD).
		const lone = new Uint8Array(6);
		const loneRes = enc.encodeInto('\uD800\uDC00'.slice(0, 1), lone);
		assert.deepEqual(loneRes, { read: 1, written: 3 });
		assert.deepEqual([...lone.slice(0, 3)], [0xef, 0xbf, 0xbd]);
	});

	test('VirtualTextDecoder handles labels, streaming split bytes, BOM, fatal errors, windows-1252, and utf-16', async () => {
		const { VirtualTextDecoder } = await loadWebPlatform();

		assert.throws(() => new VirtualTextDecoder('not-an-encoding'), RangeError);
		assert.throws(() => new VirtualTextDecoder().decode('bad'), TypeError);

		// Streaming split across a 4-byte emoji.
		const dec = new VirtualTextDecoder('utf-8');
		const p1 = dec.decode(new Uint8Array([0xf0, 0x9f]), { stream: true });
		const p2 = dec.decode(new Uint8Array([0x98, 0x80]));
		assert.equal(p1 + p2, '\uD83D\uDE00');

		// BOM handling.
		const bomBytes = new Uint8Array([0xef, 0xbb, 0xbf, 0x6f, 0x6b]);
		assert.equal(new VirtualTextDecoder('utf-8').decode(bomBytes), 'ok');
		assert.equal(
			new VirtualTextDecoder('utf-8', { ignoreBOM: true }).decode(bomBytes),
			'\ufeffok',
		);

		// Fatal vs replacement decoding.
		const badUtf8 = new Uint8Array([0xff, 0xfe]);
		assert.throws(
			() => new VirtualTextDecoder('utf-8', { fatal: true }).decode(badUtf8),
			TypeError,
		);
		assert.equal(
			new VirtualTextDecoder('utf-8').decode(badUtf8),
			'\ufffd\ufffd',
		);

		// windows-1252 euro sign at 0x80.
		assert.equal(
			new VirtualTextDecoder('windows-1252').decode(
				new Uint8Array([0x80, 0x41]),
			),
			'\u20acA',
		);

		// utf-16le and utf-16be.
		assert.equal(
			new VirtualTextDecoder('utf-16le').decode(new Uint8Array([0x41, 0x00])),
			'A',
		);
		assert.equal(
			new VirtualTextDecoder('utf-16be').decode(new Uint8Array([0x00, 0x42])),
			'B',
		);
	});
});
