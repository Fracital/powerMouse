import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadRouteUrl() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { XORCodec } from './src/Codecs.ts';
				export {
					parseDataURI,
					createDataURI,
					formQuery,
					isDocumentKind,
					addRouteScope,
					setRouteScopes,
					routeScopeList,
				} from './src/routeURL.ts';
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

test('parseDataURI and createDataURI roundtrip percent-encoded and UTF-8 base64 payloads', async () => {
	const { parseDataURI, createDataURI } = await loadRouteUrl();

	const plain = parseDataURI('text/javascript,%7B%22ok%22%3Atrue%7D');
	assert.equal(plain.mime, 'text/javascript');
	assert.deepEqual(plain.attributes, []);
	assert.equal(plain.data, '{"ok":true}');

	// Invalid percent encoding is preserved raw.
	const badPct = parseDataURI('text/plain,%ZZ');
	assert.equal(badPct.data, '%ZZ');

	// Missing comma returns empty data.
	assert.deepEqual(parseDataURI('text/plain'), {
		mime: 'text/plain',
		attributes: [],
		data: '',
	});

	// UTF-8 base64 roundtrip including emoji and CJK.
	const orig = {
		mime: 'text/html',
		attributes: ['charset=utf-8', 'base64'],
		data: '<p>cafe \u00e9 \u4e2d\u6587 \u{1f600}</p>',
	};
	const uri = createDataURI(orig);
	assert.ok(uri.startsWith('data:text/html;charset=utf-8;base64,'));
	assert.deepEqual(parseDataURI(uri.slice(5)), orig);

	const encodedPlain = createDataURI({
		mime: 'text/plain',
		attributes: [],
		data: 'a b?c#d',
	});
	assert.equal(encodedPlain, 'data:text/plain,a%20b%3Fc%23d');
	assert.equal(parseDataURI(encodedPlain.slice(5)).data, 'a b?c#d');
});

test('isDocumentKind, formQuery, and routeScopeList handle expected cases', async () => {
	const {
		XORCodec,
		formQuery,
		isDocumentKind,
		addRouteScope,
		setRouteScopes,
		routeScopeList,
	} = await loadRouteUrl();

	assert.equal(isDocumentKind('html'), true);
	assert.equal(isDocumentKind('binary'), false);

	const codec = new XORCodec('k');
	assert.equal(formQuery(codec, '?'), '?');
	assert.equal(formQuery(codec, '?a=1&b=2'), '?a=1&b=2');

	setRouteScopes([]);
	addRouteScope('https://proxy.example', '/stomp/');
	assert.ok(routeScopeList().includes('https://proxy.example/stomp/'));
	setRouteScopes([]);
	assert.deepEqual(routeScopeList(), []);
});
