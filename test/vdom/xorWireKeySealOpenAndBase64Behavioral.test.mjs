import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadXorWire() {
	const entry = path.resolve('src/xorWire.ts');
	const built = await esbuild.build({
		entryPoints: [entry],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = built.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('xorWire textOf/asciiInto/bytesOf enforce canonical encoding and handle >8192 chunks', async () => {
	const { asciiInto, bytesOf, textOf } = await loadXorWire();

	// asciiInto rejects short buffer and non-ASCII
	assert.equal(asciiInto('abcd', new Uint8Array(3)), -1);
	assert.equal(asciiInto('ab\u00e9', new Uint8Array(4)), -1);
	const dst = new Uint8Array(4);
	assert.equal(asciiInto('abcd', dst), 4);
	assert.deepEqual(Array.from(dst), [97, 98, 99, 100]);

	// textOf rejects non-ASCII without WIDE lead, half UTF-16 unit, and non-canonical WIDE ASCII
	assert.equal(textOf(new Uint8Array([0x80])), null);
	assert.equal(textOf(new Uint8Array([0xff, 0x00])), null);
	assert.equal(textOf(new Uint8Array([0xff, 0x00, 0x41])), null);

	// Chunked >8192 ASCII and wide UTF-16 roundtrips
	const bigAscii = 'a'.repeat(9000);
	assert.equal(textOf(bytesOf(bigAscii)), bigAscii);

	const bigWide = '\u4e2d'.repeat(8500);
	assert.equal(textOf(bytesOf(bigWide)), bigWide);
});

test('xorWire unbase64, seal/open, and key helpers enforce strict validation', async () => {
	const {
		base64,
		unbase64,
		seal,
		open,
		keyHalves,
		validKey,
		generateKey,
		bytesOf,
		textOf,
	} = await loadXorWire();

	// Invalid unbase64 cases: len % 4 === 1, non-zero trailing bits, bad chars
	assert.equal(unbase64('A'), null);
	assert.equal(unbase64('AB'), null); // low 4 bits of 'B' non-zero
	assert.equal(unbase64('AAB'), null); // low 2 bits of 'B' non-zero
	assert.equal(unbase64('AA=='), null);
	assert.equal(unbase64('++//'), null);
	assert.equal(unbase64('A\u00e9AA'), null);

	// Valid empty and mod-3 lengths
	for (const len of [0, 1, 2, 3, 4, 5, 6]) {
		const raw = Uint8Array.from({ length: len }, (_, i) => (i * 37) & 0xff);
		assert.deepEqual(unbase64(base64(raw)), raw);
	}

	const key = generateKey();
	assert.equal(validKey(key), true);
	assert.equal(validKey(key.toUpperCase()), false);
	assert.equal(validKey('1234'), false);
	const [a, b] = keyHalves(key);
	for (const msg of ['', 'x', 'xy', 'xyz', 'xyzw', 'caf\u00e9\ud800']) {
		const token = seal(bytesOf(msg), a, b);
		const opened = open(token, a, b);
		assert.ok(opened !== null);
		assert.equal(textOf(opened), msg);
	}
	assert.equal(open('!', a, b), null);
});
