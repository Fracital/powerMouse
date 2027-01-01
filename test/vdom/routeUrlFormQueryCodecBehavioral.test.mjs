import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { formQuery, parseRoutedURL } from './src/routeURL';
				export { default as GenericCodec, AESCodec, Base64Codec, XORCodec } from './src/Codecs';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('formQuery decodes Base64Codec queries containing $, ~, and :', async () => {
	const { formQuery, parseRoutedURL, Base64Codec } = await loadModules();
	const codec = new Base64Codec('');
	const cases = ['q=hello&p=2', 'a=>>>', 'x=1&y=2&z=test+val/ok=end'];
	for (const query of cases) {
		const encoded = codec.encode(query);
		assert.equal(formQuery(codec, `?=${encoded}`), `?${query}`);
		const dir = '/stomp/abc/';
		const routed = `${dir}html/${codec.encode('https://example.com/search')}?=${encoded}`;
		const parsed = parseRoutedURL(routed, codec, dir);
		assert.equal(
			parsed.url.url.href,
			new URL(`https://example.com/search?${query}`).href,
		);
	}
	assert.equal(formQuery(codec, '?='), '?');
	assert.equal(formQuery(codec, '?q=plain&p=2'), '?q=plain&p=2');
	assert.equal(formQuery(codec, '?=bad value!'), '?=bad value!');
});

test('formQuery decodes AESCodec queries across 20 random encodings', async () => {
	const { formQuery, parseRoutedURL, AESCodec } = await loadModules();
	const codec = new AESCodec(AESCodec.generateKey());
	const dir = '/stomp/aes/';
	const base = codec.encode('https://example.com/find');
	for (let i = 0; i < 20; i++) {
		const query = `q=item+${i}&page=${i + 1}`;
		const encoded = codec.encode(query);
		assert.equal(formQuery(codec, `?=${encoded}`), `?${query}`);
		const parsed = parseRoutedURL(`${dir}html/${base}?=${encoded}`, codec, dir);
		assert.equal(parsed.url.url.href, `https://example.com/find?${query}`);
	}
});
