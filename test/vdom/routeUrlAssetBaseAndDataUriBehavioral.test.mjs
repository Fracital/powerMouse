import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadRouteURL() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					assetBase,
					isDocumentKind,
					createDataURI,
					parseDataURI,
					addRouteScope,
					routeScopeList,
					addRouteScopes,
				} from './src/routeURL.ts';
				export { default as StompURL } from './src/StompURL.ts';
				export { default as GenericCodec } from './src/Codecs.ts';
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

test('assetBase swaps controller directory for scope and preserves origin prefix', async () => {
	const { assetBase, StompURL, GenericCodec } = await loadRouteURL();
	const codec = new GenericCodec();

	const withOrigin = new StompURL(
		'https://example.com/app',
		codec,
		'https://proxy.example/stomp/tab1/',
	);
	assert.equal(
		assetBase(withOrigin, {
			scope: '/stomp/',
			directory: '/stomp/tab1/',
		}),
		'https://proxy.example/stomp/',
	);

	// No scope falls back to url.directory
	assert.equal(assetBase(withOrigin), 'https://proxy.example/stomp/tab1/');

	// Non-matching directory stays untouched
	assert.equal(
		assetBase(withOrigin, {
			scope: '/other/',
			directory: '/other/tab9/',
		}),
		'https://proxy.example/stomp/tab1/',
	);

	// Relative directory swaps cleanly
	const rel = new StompURL('https://example.com/app', codec, '/stomp/tab1/');
	assert.equal(
		assetBase(rel, { scope: '/stomp/', directory: '/stomp/tab1/' }),
		'/stomp/',
	);
});

test('isDocumentKind, createDataURI/parseDataURI, and route scopes roundtrip cleanly', async () => {
	const {
		isDocumentKind,
		createDataURI,
		parseDataURI,
		addRouteScope,
		routeScopeList,
		addRouteScopes,
	} = await loadRouteURL();

	assert.equal(isDocumentKind('html'), true);
	assert.equal(isDocumentKind('binary'), false);
	assert.equal(isDocumentKind('xhr'), false);

	const b64 = parseDataURI('text/plain;charset=utf-8;base64,aGVsbG8=');
	assert.equal(b64.mime, 'text/plain');
	assert.deepEqual(b64.attributes, ['charset=utf-8', 'base64']);
	assert.equal(b64.data, 'hello');
	assert.equal(
		createDataURI(b64),
		'data:text/plain;charset=utf-8;base64,aGVsbG8=',
	);

	// UTF-8 base64 payload decodes properly
	const utf8 = parseDataURI('text/plain;base64,Y2Fmw6k=');
	assert.equal(utf8.data, 'café');

	// Percent-encoded plain body decodes cleanly
	const plain = parseDataURI('text/plain;charset=utf-8,hi%20there');
	assert.equal(plain.mime, 'text/plain');
	assert.deepEqual(plain.attributes, ['charset=utf-8']);
	assert.equal(plain.data, 'hi there');

	// Missing comma returns empty data
	assert.deepEqual(parseDataURI('text/html;charset=utf-8'), {
		mime: 'text/html',
		attributes: ['charset=utf-8'],
		data: '',
	});

	addRouteScope('https://p1.example', '/stomp/');
	addRouteScopes(['https://p2.example/s/', 'https://p1.example/stomp/']);
	assert.deepEqual(routeScopeList().sort(), [
		'https://p1.example/stomp/',
		'https://p2.example/s/',
	]);
});
