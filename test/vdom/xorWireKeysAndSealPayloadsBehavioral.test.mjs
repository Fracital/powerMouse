import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadXorWire() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					generateKey,
					validKey,
					keyHalves,
					bytesOf,
					textOf,
					seal,
					open,
				} from './src/xorWire.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('xorWire generateKey, validKey, and keyHalves validate 16-hex wire keys', async () => {
	const { generateKey, validKey, keyHalves } = await loadXorWire();

	const key = generateKey();
	assert.equal(key.length, 16);
	assert.equal(validKey(key), true);

	assert.equal(validKey(key.toUpperCase().replace(/[0-9]/g, 'A')), false);
	assert.equal(validKey(key.slice(0, 15)), false);
	assert.equal(validKey(key + '0'), false);
	assert.equal(validKey('zzzzzzzzzzzzzzzz'), false);
	assert.equal(validKey(null), false);
	assert.equal(validKey(12345), false);

	assert.deepEqual(keyHalves('0000000100000002'), [1, 2]);
	assert.deepEqual(keyHalves('ffffffff80000000'), [-1, -2147483648]);
	assert.deepEqual(keyHalves('zzzzzzzzzzzzzzzz'), [0, 0]);
});

test('xorWire seal and open roundtrip empty, 1B, ASCII, URL, emoji, and 500-char payloads', async () => {
	const { generateKey, keyHalves, bytesOf, textOf, seal, open } =
		await loadXorWire();
	const [a, b] = keyHalves(generateKey());

	const payloads = [
		'',
		'x',
		'hello world',
		'https://example.com/path?a=1&b=two#frag',
		'emoji 🚀🔥✨ café',
		'a'.repeat(500),
		'日本語🚀'.repeat(100),
	];

	for (const input of payloads) {
		const raw = bytesOf(input);
		const copy = raw.slice();
		const sealed = seal(copy, a, b);
		assert.match(sealed, /^[A-Za-z0-9\-_]*$/);
		const opened = open(sealed, a, b);
		assert.ok(opened instanceof Uint8Array);
		assert.deepEqual(opened, raw);
		assert.equal(textOf(opened), input);
	}

	assert.equal(open('bad!token', a, b), null);
	assert.equal(open('a', a, b), null);
});
