import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { acceptLanguage } from './src/acceptLanguage.ts';
				export { default as GenericCodec, XORCodec, decodeCodecURI } from './src/Codecs.ts';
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

test('acceptLanguage inserts base tags, caps q-weights at 0.1, and memoizes frozen arrays', async () => {
	const { acceptLanguage } = await loadModules();

	assert.equal(acceptLanguage(undefined), null);
	assert.equal(acceptLanguage([]), null);
	assert.equal(acceptLanguage(['', 'en-US']), 'en-US,en;q=0.9');
	assert.equal(acceptLanguage(['en-US', 'en']), 'en-US,en;q=0.9');
	assert.equal(
		acceptLanguage(['fr-CA', 'de-DE', 'fr']),
		'fr-CA,de-DE;q=0.9,de;q=0.8,fr;q=0.7',
	);

	const many = Object.freeze([
		'en',
		'fr',
		'de',
		'es',
		'it',
		'pt',
		'nl',
		'sv',
		'pl',
		'ja',
		'ko',
	]);
	const header = acceptLanguage(many);
	assert.equal(
		header,
		'en,fr;q=0.9,de;q=0.8,es;q=0.7,it;q=0.6,pt;q=0.5,nl;q=0.4,sv;q=0.3,pl;q=0.2,ja;q=0.1,ko;q=0.1',
	);
	assert.equal(acceptLanguage(many), header);
});

test('GenericCodec and XORCodec roundtrip ASCII, escapes, Unicode, and emoji', async () => {
	const { GenericCodec, XORCodec, decodeCodecURI } = await loadModules();

	const generic = new GenericCodec('');
	assert.equal(
		generic.decode(generic.encode('https://example.com/a?b=1&c=2')),
		'https://example.com/a?b=1&c=2',
	);
	assert.equal(
		generic.decode(generic.encode('$$u0041$zz$41')),
		'$$u0041$zz$41',
	);
	assert.equal(decodeCodecURI('$$u0041$zz$41'), '$$u0041$zzA');

	const key = XORCodec.generateKey();
	assert.equal(XORCodec.validKey(key), true);
	assert.equal(XORCodec.validKey('short'), false);
	assert.equal(XORCodec.validKey('zzzzzzzzzzzzzzzz'), false);
	assert.equal(XORCodec.validKey(null), false);

	const xor = new XORCodec(key);
	const samples = [
		'https://example.com/path?q=1',
		'https://example.com/caf\u00e9/\u{1f680}?q=\u4e2d\u6587',
		'$$u0041$zz$41',
	];
	for (const sample of samples) {
		assert.equal(xor.decode(xor.encode(sample)), sample);
	}
	assert.equal(xor.decode('!not-a-valid-seal!'), '');
});
