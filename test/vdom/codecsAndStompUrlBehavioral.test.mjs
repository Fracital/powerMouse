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

test('Codecs round-trips XORCodec, Unicode $uXXXX, empty/special chars, and malformed escapes', async () => {
	const { XORCodec, encodeCodecURI, decodeCodecURI } =
		await loadModule('src/Codecs.ts');

	// encodeCodecURI / decodeCodecURI edge cases
	assert.equal(decodeCodecURI(''), '');
	assert.equal(decodeCodecURI('plain-text'), 'plain-text');
	assert.equal(decodeCodecURI('$ZZ'), '$ZZ'); // invalid hex kept literal
	assert.equal(decodeCodecURI('$uZZZZ'), '$uZZZZ'); // invalid unicode escape kept literal
	assert.equal(decodeCodecURI('$'), '$'); // trailing escape char kept literal

	const unicodeSample = 'caf\u00e9 \u2603 \u4e2d\u6587 a+b/c?d=e#f';
	assert.equal(decodeCodecURI(encodeCodecURI(unicodeSample)), unicodeSample);

	// XORCodec round-trip (encode/decode/encodeStable)
	const codec = new XORCodec(XORCodec.generateKey());
	const inputs = [
		'',
		'https://example.com/',
		'https://example.com/path?a=1&b=2#frag',
		'https://example.com/u/\u2603/\u4e2d',
	];
	for (const input of inputs) {
		const enc = codec.encode(input);
		assert.equal(codec.decode(enc), input);
	}
	assert.equal(
		codec.decode(codec.encodeStable('https://example.com/stable')),
		'https://example.com/stable',
	);
});

test('StompURL parses URLs, preserves query/hash, seals/opens fragments, and validates inputs', async () => {
	const {
		default: StompURL,
		isUrlLike,
		openFragment,
		sealFragmentText,
		sealedFragmentText,
	} = await loadModule('src/StompURL.ts');
	const { XORCodec } = await loadModule('src/Codecs.ts');

	const codec = new XORCodec(XORCodec.generateKey());
	assert.equal(isUrlLike('https://example.com/'), true);
	assert.equal(isUrlLike(new URL('https://example.com/')), true);
	assert.equal(isUrlLike(123), false);

	assert.throws(() => new StompURL(123, codec, '/stomp/k/'), TypeError);
	assert.throws(
		() => new StompURL('https://example.com/', codec, 42),
		TypeError,
	);
	assert.throws(() => new StompURL('not-a-url', codec, '/stomp/k/'), TypeError);

	const u = new StompURL(
		'https://example.com/a/b?k=v&empty=#section-1',
		codec,
		'/stomp/k/',
	);
	assert.equal(u.toString(), 'https://example.com/a/b?k=v&empty=#section-1');

	// encode() with unsealed vs sealed fragment
	const unsealed = u.encode(false);
	assert.ok(unsealed.endsWith('#section-1'));
	const sealed = u.encode(true);
	const sealedFrag = sealed.slice(sealed.indexOf('#') + 1);
	assert.ok(sealedFrag.startsWith('~'));
	assert.equal(sealedFragmentText(codec, sealedFrag), 'section-1');
	assert.equal(openFragment(codec, sealedFrag), 'section-1');
	assert.equal(openFragment(codec, 'plain-hash'), 'plain-hash');
	assert.equal(sealFragmentText(codec, ''), '');

	// StompURL.of and StompURL.from preserve codec, directory, and mark
	const ofUrl = StompURL.of(
		new URL('https://other.example/x'),
		codec,
		'/stomp/k/',
	);
	assert.equal(ofUrl.toString(), 'https://other.example/x');
	u.mark = 'm1';
	const fromUrl = StompURL.from(new URL('https://third.example/y'), u);
	assert.equal(fromUrl.mark, 'm1');
	assert.equal(fromUrl.directory, '/stomp/k/');
	assert.equal(fromUrl.toString(), 'https://third.example/y');

	// chrome-extension:// URLs normalize to https://<id>.invalid
	const extId = 'a'.repeat(32);
	const extUrl = new StompURL(
		`chrome-extension://${extId}/popup.html?x=1`,
		codec,
		'/stomp/k/',
	);
	assert.equal(extUrl.url.href, `https://${extId}.invalid/popup.html?x=1`);
});
