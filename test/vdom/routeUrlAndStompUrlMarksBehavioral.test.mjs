import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					default as GenericCodec,
					XORCodec,
					Base64Codec,
					AESCodec,
				} from './src/Codecs.ts';
				export { default as StompURL } from './src/StompURL.ts';
				export { routeURL, parseRoutedURL } from './src/routeURL.ts';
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

test('routeURL and parseRoutedURL roundtrip across plain, xor, base64, and aes codecs', async () => {
	const {
		GenericCodec,
		XORCodec,
		Base64Codec,
		AESCodec,
		StompURL,
		routeURL,
		parseRoutedURL,
	} = await loadModules();
	const dir = '/stomp/tab1/';
	const target = 'https://example.com/dir/page.html?a=1&b=two#section';

	for (const codec of [
		new GenericCodec(),
		new XORCodec('k'),
		new Base64Codec(),
		new AESCodec('pass'),
	]) {
		const stomp = new StompURL(target, codec, dir);
		const routed = routeURL('html', stomp);
		assert.ok(routed.startsWith(`${dir}html/`));
		const parsed = parseRoutedURL(routed, codec, dir);
		assert.equal(parsed.resource, 'html');
		assert.equal(parsed.url.url.href, target);
		assert.equal(parsed.cacheMark, '');
		assert.equal(parsed.integrity, '');
	}
});

test('parseRoutedURL parses binary;m= and ;sri= marks and preserves empty query/hash', async () => {
	const { XORCodec, StompURL, routeURL, parseRoutedURL } = await loadModules();
	const codec = new XORCodec('k');
	const dir = '/stomp/tab2/';

	const stomp = new StompURL('https://cdn.example.com/app.js?#', codec, dir);
	stomp.mark = 'AbCdEf12';
	const routed = routeURL('binary', stomp);
	assert.ok(routed.startsWith(`${dir}binary;m=AbCdEf12/`));

	const parsed = parseRoutedURL(routed, codec, dir);
	assert.equal(parsed.resource, 'binary');
	assert.equal(parsed.cacheMark, 'AbCdEf12');
	assert.equal(parsed.url.url.href, 'https://cdn.example.com/app.js?#');

	// Verify ;sri= mark extraction alongside ;m=.
	const encoded = codec.encode('https://cdn.example.com/lib.js');
	const withSri = `${dir}binary;m=Mark1234;sri=sha256-abc/${encoded}`;
	const sriParsed = parseRoutedURL(withSri, codec, dir);
	assert.equal(sriParsed.resource, 'binary');
	assert.equal(sriParsed.cacheMark, 'Mark1234');
	assert.equal(sriParsed.integrity, 'sha256-abc');
	assert.equal(sriParsed.url.url.href, 'https://cdn.example.com/lib.js');

	// Guard errors on malformed routes.
	assert.throws(
		() => parseRoutedURL('/other/html/x', codec, dir),
		/Outside directory/,
	);
	assert.throws(
		() => parseRoutedURL(`${dir}missing-slash`, codec, dir),
		/Invalid route/,
	);
});
