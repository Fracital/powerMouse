import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					asciiInto,
					asciiText,
					bytesOf,
					textOf,
					seal,
					open,
					generateKey,
					keyHalves,
					validKey,
				} from './src/xorWire.ts';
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

test('asciiText and asciiInto preserve exact parity across 0/31/32/8193 byte boundaries', async () => {
	const { asciiInto, asciiText } = await loadModule();
	const enc = new TextEncoder();
	for (const len of [0, 1, 31, 32, 33, 222, 8192, 8193]) {
		const expected = 'a'.repeat(len);
		const bytes = enc.encode(expected);
		assert.equal(asciiText(bytes), expected);
	}

	if (typeof SharedArrayBuffer === 'function') {
		const sab = new SharedArrayBuffer(40);
		const view = new Uint8Array(sab);
		view.fill(0x62); // 'b'
		assert.equal(asciiText(view), 'b'.repeat(40));
	}

	const dst = new Uint8Array(4);
	assert.equal(asciiInto('abcd', dst), 4);
	assert.equal(asciiInto('abcde', dst), -1);
	assert.equal(asciiInto('ab\u00e9', dst), -1);
});

test('seal/open round-trip empty, ASCII 31B/32B boundary, and wide UTF-16 including lone surrogates', async () => {
	const { bytesOf, textOf, seal, open, generateKey, keyHalves, validKey } =
		await loadModule();
	const key = generateKey();
	assert.equal(validKey(key), true);
	assert.equal(validKey('short'), false);
	const [a, b] = keyHalves(key);

	const samples = [
		'',
		'x'.repeat(31),
		'x'.repeat(32),
		'x'.repeat(33),
		'https://example.com/caf\u00e9/\u2603/\u{1f600}',
		'lone-\ud800-half',
	];
	for (const s of samples) {
		const sealed = seal(bytesOf(s), a, b);
		const opened = open(sealed, a, b);
		assert.ok(opened instanceof Uint8Array);
		assert.equal(textOf(opened), s);
	}
});

test('textOf and open reject non-canonical and malformed inputs', async () => {
	const { textOf, open, keyHalves, generateKey } = await loadModule();
	const [a, b] = keyHalves(generateKey());

	// Non-ASCII byte without WIDE lead.
	assert.equal(textOf(new Uint8Array([0x41, 0x80])), null);
	// WIDE lead with odd number of payload bytes.
	assert.equal(textOf(new Uint8Array([0xff, 0x00])), null);
	// WIDE lead wrapping all-ASCII bytes (non-canonical).
	assert.equal(textOf(new Uint8Array([0xff, 0x00, 0x41])), null);
	// Invalid base64url characters and 1-char tail.
	assert.equal(open('abc!', a, b), null);
	assert.equal(open('a', a, b), null);
});
