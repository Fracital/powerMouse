import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

async function loadModule(entryPoint) {
	const result = await build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('acceptLanguage builds Chrome-style weights, appends base languages, and skips invalid entries', async () => {
	const { acceptLanguage } = await loadModule('src/acceptLanguage.ts');

	assert.equal(acceptLanguage(undefined), null);
	assert.equal(acceptLanguage([]), null);
	assert.equal(acceptLanguage(['en-US']), 'en-US,en;q=0.9');
	assert.equal(
		acceptLanguage(['fr-CA', 'fr', 'de-DE', 'fr-CA']),
		'fr-CA,fr;q=0.9,de-DE;q=0.8,de;q=0.7',
	);

	// Frozen list uses cache and floors weight at q=0.1
	const many = Object.freeze([
		'a',
		'b',
		'c',
		'd',
		'e',
		'f',
		'g',
		'h',
		'i',
		'j',
		'k',
	]);
	const res = acceptLanguage(many);
	assert.ok(res.endsWith(',k;q=0.1'));
	assert.equal(acceptLanguage(many), res);
});

test('byteString converts ASCII and UTF-8 byte strings and rejects invalid UTF-8', async () => {
	const { pastASCII, utf8Text, utf8Bytes } =
		await loadModule('src/byteString.ts');

	assert.equal(pastASCII('hello'), false);
	assert.equal(pastASCII('caf\u00e9'), true);
	assert.equal(utf8Text('ascii'), 'ascii');
	assert.equal(utf8Bytes('ascii'), 'ascii');

	const sample = 'caf\u00e9 \u2603';
	assert.equal(utf8Text(utf8Bytes(sample)), sample);
	// Invalid UTF-8 byte sequence returns null
	assert.equal(utf8Text('\xff\xfe'), null);
});

test('urlShape preserves empty query/hash, replaces query, and detects unresolvable URLs', async () => {
	const {
		beforeFragment,
		fragmentOf,
		queryOf,
		dataBody,
		withQuery,
		unresolvable,
	} = await loadModule('src/urlShape.ts');

	assert.equal(
		beforeFragment('https://a.example/p?#f'),
		'https://a.example/p?',
	);
	assert.equal(fragmentOf('https://a.example/p#'), '#');
	assert.equal(fragmentOf('https://a.example/p'), '');
	assert.equal(queryOf('https://a.example/p?'), '?');
	assert.equal(queryOf('https://a.example/p#?notquery'), '');
	assert.equal(queryOf('https://a.example/p?x=1#f'), '?x=1');
	assert.equal(dataBody(new URL('data:text/plain,a?b#frag')), 'text/plain,a?b');
	assert.equal(
		withQuery(new URL('https://a.example/p?old=1#f'), '?').href,
		'https://a.example/p?#f',
	);
	assert.equal(unresolvable('https://', 'https://a.example/'), true);
	assert.equal(unresolvable('/rel', 'https://a.example/'), false);
	assert.equal(unresolvable('a b', 'https://a.example/'), false);
});

test('xorWire seals/opens ASCII and wide UTF-16 strings and rejects malformed base64/canonical forms', async () => {
	const {
		bytesOf,
		textOf,
		base64,
		unbase64,
		seal,
		open,
		keyHalves,
		validKey,
		generateKey,
	} = await loadModule('src/xorWire.ts');

	const key = generateKey();
	assert.equal(validKey(key), true);
	assert.equal(validKey('INVALID'), false);
	const [a, b] = keyHalves(key);

	for (const sample of ['', 'https://example.com/?a=1#h', 'caf\u00e9 \u2603']) {
		const raw = bytesOf(sample);
		assert.equal(textOf(raw), sample);
		const sealed = seal(raw, a, b);
		const opened = open(sealed, a, b);
		assert.ok(opened);
		assert.equal(textOf(opened), sample);
	}

	// Non-canonical wide prefix for all-ASCII must be rejected
	assert.equal(textOf(new Uint8Array([0xff, 0x00, 0x61])), null);
	// High byte without WIDE prefix rejected
	assert.equal(textOf(new Uint8Array([0x80])), null);
	// Odd-byte length after WIDE prefix rejected
	assert.equal(textOf(new Uint8Array([0xff, 0x01])), null);

	// Invalid unbase64 inputs return null
	assert.equal(unbase64('a'), null);
	assert.equal(unbase64('ab=c'), null);
	assert.equal(unbase64('AB'), unbase64('AB'));
	assert.equal(base64(new Uint8Array([0, 1, 2])), 'AAEC');
	assert.equal(unbase64('AAEC')?.length, 3);
	// Non-zero trailing padding bits rejected
	assert.equal(unbase64('AB'), null);
});
