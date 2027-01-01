import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { nestedTopOf, routeHTML } from './src/rewriteHTML';
				export { Base64Codec } from './src/Codecs';
				export { default as StompURL } from './src/StompURL';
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

test('nestedTopOf extracts canonical, port, uppercase, and invalid-punycode origins', async () => {
	const { nestedTopOf, routeHTML, Base64Codec, StompURL } = await loadModules();
	const codec = new Base64Codec('');
	const dir = '/stomp/t1/';
	const config = { directory: dir, codec: 'base64' };
	const makeUrl = (u) => new StompURL(new URL(u), codec, dir);

	const canon = routeHTML(
		makeUrl('https://child.example/page'),
		makeUrl('https://top.example/'),
		config,
		false,
		'https://top.example',
	);
	assert.equal(nestedTopOf(canon, dir, codec), 'https://top.example');

	const withPort = routeHTML(
		makeUrl('https://child.example/page'),
		makeUrl('https://top.example/'),
		config,
		false,
		'https://TOP.example:8443/path',
	);
	assert.equal(nestedTopOf(withPort, dir, codec), 'https://top.example:8443');

	const badPuny = routeHTML(
		makeUrl('https://child.example/page'),
		makeUrl('https://top.example/'),
		config,
		false,
		'https://xn--99999999/a',
	);
	assert.equal(nestedTopOf(badPuny, dir, codec), null);

	const topLevel = routeHTML(
		makeUrl('https://top.example/page'),
		makeUrl('https://top.example/'),
		config,
		false,
		false,
	);
	assert.equal(nestedTopOf(topLevel, dir, codec), null);
});
