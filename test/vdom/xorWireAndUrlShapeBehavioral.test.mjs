import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const built = await esbuild.build({
		stdin: {
			contents: `
				export {
					bytesOf,
					generateKey,
					keyHalves,
					open,
					seal,
					textOf,
					validKey,
				} from './src/xorWire.ts';
				export {
					beforeFragment,
					dataBody,
					fragmentOf,
					queryOf,
					unresolvable,
					withQuery,
				} from './src/urlShape.ts';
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

test('xorWire roundtrips strings including surrogates and enforces validKey and key bits', async () => {
	const { bytesOf, generateKey, keyHalves, open, seal, textOf, validKey } =
		await loadModules();

	const key = generateKey();
	assert.equal(validKey(key), true);
	assert.equal(validKey('ABCDEF0123456789'), false);
	assert.equal(validKey('short'), false);
	assert.equal(validKey('zzzzzzzzzzzzzzzz'), false);
	assert.equal(validKey(123), false);

	const [a, b] = keyHalves(key);
	const samples = [
		'',
		'https://example.test/path?q=1#h',
		'caf\u00e9',
		'lone-\ud800-surrogate',
		'emoji-\u{1f600}',
		'x'.repeat(500),
	];
	for (const s of samples) {
		const sealed = seal(bytesOf(s), a, b);
		const opened = open(sealed, a, b);
		assert.ok(opened !== null);
		assert.equal(textOf(opened), s);
	}

	// Flipped key bit does not recover plaintext.
	const target = 'https://secret.example.test/';
	const sealed = seal(bytesOf(target), a, b);
	const wrong = open(sealed, a ^ 1, b);
	assert.ok(wrong === null || textOf(wrong) !== target);

	// Invalid wire payloads are rejected.
	assert.equal(open('!!!not-base64!!!', a, b), null);
	assert.equal(textOf(new Uint8Array([0x80])), null);
});

test('urlShape helpers handle queries, fragments, data URLs, and unresolvable checks', async () => {
	const {
		beforeFragment,
		dataBody,
		fragmentOf,
		queryOf,
		unresolvable,
		withQuery,
	} = await loadModules();

	assert.equal(
		beforeFragment('https://example.test/a?x=1#frag'),
		'https://example.test/a?x=1',
	);
	assert.equal(fragmentOf('https://example.test/a?x=1#frag'), '#frag');
	assert.equal(fragmentOf('https://example.test/a'), '');
	assert.equal(queryOf('https://example.test/a?x=1#frag'), '?x=1');
	assert.equal(queryOf('https://example.test/a#frag'), '');

	const updated = withQuery(
		new URL('https://example.test/p?old=1#h'),
		'?new=2',
	);
	assert.equal(updated.href, 'https://example.test/p?new=2#h');

	assert.equal(
		dataBody(new URL('data:text/plain;base64,SGVsbG8=')),
		'text/plain;base64,SGVsbG8=',
	);
	assert.equal(unresolvable('/relative/path', 'https://example.test/'), false);
	assert.equal(unresolvable('http://[::1', 'https://example.test/'), true);
});
