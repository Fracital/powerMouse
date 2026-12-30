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

function makeStompURL(StompURL, XORCodec, target) {
	const codec = new XORCodec(XORCodec.generateKey());
	return new StompURL(new URL(target), codec, '/stomp/k7qx2m/');
}

test('routeURL handles data URIs, blob origins, document kinds, form queries, and routed URL round-trips', async () => {
	const {
		parseDataURI,
		createDataURI,
		setBlobOrigins,
		proxyBlobURL,
		pageBlobURL,
		isDocumentKind,
		formQuery,
		routeURL,
		parseRoutedURL,
	} = await loadModule('src/routeURL.ts');
	const { default: StompURL } = await loadModule('src/StompURL.ts');
	const { XORCodec } = await loadModule('src/Codecs.ts');

	// parseDataURI / createDataURI round-trip (base64 UTF-8 and percent-encoded)
	const b64 = createDataURI({
		mime: 'text/plain',
		attributes: ['charset=utf-8', 'base64'],
		data: 'hello \u00e9 \u2603',
	});
	assert.deepEqual(parseDataURI(b64.slice('data:'.length)), {
		mime: 'text/plain',
		attributes: ['charset=utf-8', 'base64'],
		data: 'hello \u00e9 \u2603',
	});

	const pct = createDataURI({
		mime: 'text/javascript',
		attributes: [],
		data: '{"a":"hello%20world"}',
	});
	assert.deepEqual(parseDataURI(pct.slice('data:'.length)), {
		mime: 'text/javascript',
		attributes: [],
		data: '{"a":"hello%20world"}',
	});

	// Malformed percent-encoding keeps raw body instead of throwing
	assert.equal(parseDataURI('text/plain,%E0%A4%A').data, '%E0%A4%A');
	// Missing comma returns empty data
	assert.deepEqual(parseDataURI('text/plain'), {
		mime: 'text/plain',
		attributes: [],
		data: '',
	});

	// Blob URL origin mapping
	setBlobOrigins('https://app.example', 'https://proxy.example');
	const pageBlob =
		'blob:https://app.example/550e8400-e29b-41d4-a716-446655440000';
	const proxiedBlob = proxyBlobURL(pageBlob);
	assert.ok(proxiedBlob.startsWith('blob:https://proxy.example/'));
	assert.equal(pageBlobURL(proxiedBlob), pageBlob);
	setBlobOrigins('', '');

	// Document kinds
	assert.equal(isDocumentKind('html'), true);
	assert.equal(isDocumentKind('html:nav'), true);
	assert.equal(isDocumentKind('binary'), false);
	assert.equal(isDocumentKind('js'), false);

	// Form query
	const codec = new XORCodec(XORCodec.generateKey());
	assert.equal(formQuery(codec, ''), '');
	assert.ok(formQuery(codec, '?a=1&b=2').length > 0);

	// routeURL / parseRoutedURL round-trip
	const stompUrl = new StompURL(
		new URL('https://target.example/dir/page.html?x=1'),
		codec,
		'/stomp/k7qx2m/',
	);
	const routed = routeURL('html', stompUrl);
	const parsed = parseRoutedURL(routed, codec, '/stomp/k7qx2m/');
	assert.ok(parsed);
	assert.equal(
		parsed.url.toString(),
		'https://target.example/dir/page.html?x=1',
	);
});

test('rewriteHTML identifies XML document MIME types accurately', async () => {
	const { isXMLDocumentMime } = await loadModule('src/rewriteHTML.ts');

	assert.equal(isXMLDocumentMime('application/xhtml+xml'), true);
	assert.equal(isXMLDocumentMime('application/rss+xml'), true);
	assert.equal(isXMLDocumentMime('image/svg+xml'), true);
	assert.equal(isXMLDocumentMime('text/xml'), true);
	assert.equal(isXMLDocumentMime('text/html'), false);
	assert.equal(isXMLDocumentMime('application/json'), false);
});

test('rewriteCSS routes and restores url() values and skips lazy declarations without URLs', async () => {
	const { rewriteCSSValueURLs, restoreCSSValueURLs, modifyCSS } =
		await loadModule('src/rewriteCSS.ts');
	const { default: StompURL } = await loadModule('src/StompURL.ts');
	const { XORCodec } = await loadModule('src/Codecs.ts');

	const base = makeStompURL(
		StompURL,
		XORCodec,
		'https://cdn.example/styles/main.css',
	);
	const raw = 'url("../img/bg.png") no-repeat, url(#grad)';
	const rewritten = rewriteCSSValueURLs(raw, base);
	assert.ok(rewritten.includes('/stomp/k7qx2m/'));
	assert.ok(rewritten.includes('url(#grad)'));
	const restored = restoreCSSValueURLs(rewritten, base);
	assert.ok(restored.includes('../img/bg.png'));
	assert.ok(restored.includes('url(#grad)'));

	// Lazy context without any URL passes through untouched
	const plainDecl = 'color: red; display: block;';
	assert.equal(modifyCSS(plainDecl, base, 'declarationList'), plainDecl);
});
