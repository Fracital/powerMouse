import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { XORCodec } from './src/Codecs.ts';
				export { default as StompURL } from './src/StompURL.ts';
				export { routeURL } from './src/routeURL.ts';
				export {
					unrouteURL,
					unrouteText,
					unrouteCSS,
					routedPrefix,
					scopePrefix,
				} from './src/inject/modules/Unroute.ts';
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

function makeClient(XORCodec) {
	const codec = new XORCodec('k');
	return {
		codec,
		directory: '/stomp/tab1/',
		scope: '/stomp/',
		isDOM: true,
		origin: 'https://proxy.example',
		global: {
			location: {
				origin: 'https://proxy.example',
			},
		},
		config: {
			scope: '/stomp/',
			directory: '/stomp/tab1/',
		},
		realOrigin: () => 'https://site.example',
	};
}

test('unrouteURL unroutes matching and sibling routes while returning non-proxy URLs unchanged', async () => {
	const {
		XORCodec,
		StompURL,
		routeURL,
		unrouteURL,
		routedPrefix,
		scopePrefix,
	} = await loadModules();
	const client = makeClient(XORCodec);

	assert.equal(routedPrefix(client), 'https://proxy.example/stomp/tab1/');
	assert.equal(scopePrefix(client), 'https://proxy.example/stomp/');

	// Plain external URL passes through untouched.
	assert.equal(
		unrouteURL(client, 'https://other.example/file.js?a=1#h'),
		'https://other.example/file.js?a=1#h',
	);

	// Own routed URL unroutes with query and hash preserved.
	const target = 'https://site.example/app/main.js?v=2#frag';
	const routed =
		'https://proxy.example' +
		routeURL('binary', new StompURL(target, client.codec, client.directory));
	assert.equal(unrouteURL(client, routed), target);

	// Sibling controller route under same scope unroutes cleanly.
	const sibling =
		'https://proxy.example' +
		routeURL('binary', new StompURL(target, client.codec, '/stomp/tab2/'));
	assert.equal(unrouteURL(client, sibling), target);

	// Proxy's own asset under scope (not a route) returns null.
	assert.equal(
		unrouteURL(client, 'https://proxy.example/stomp/injectDocument.js'),
		null,
	);
});

test('unrouteText and unrouteCSS restore routed URLs inside text and CSS url()', async () => {
	const { XORCodec, StompURL, routeURL, unrouteText, unrouteCSS } =
		await loadModules();
	const client = makeClient(XORCodec);

	const imgUrl = 'https://site.example/assets/logo.png?size=2';
	const routedImg =
		'https://proxy.example' +
		routeURL('binary', new StompURL(imgUrl, client.codec, client.directory));

	const plainText = 'no proxy urls here';
	assert.equal(unrouteText(client, plainText), plainText);

	const errText = `Failed to load ${routedImg} at line 10`;
	assert.equal(
		unrouteText(client, errText),
		`Failed to load ${imgUrl} at line 10`,
	);

	const plainCss = 'color: red; display: block;';
	assert.equal(unrouteCSS(client, plainCss), plainCss);

	const cssToken = `"${imgUrl}"`;
	const routedCss = `background: url("${routedImg}#url(${cssToken})") no-repeat;`;
	assert.equal(
		unrouteCSS(client, routedCss),
		`background: url(${cssToken}) no-repeat;`,
	);
});
