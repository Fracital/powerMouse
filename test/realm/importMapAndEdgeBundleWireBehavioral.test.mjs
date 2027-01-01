import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../..');

function loadTs(relPath) {
	const result = esbuild.buildSync({
		entryPoints: [path.join(root, relPath)],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
	});
	const mod = { exports: {} };
	new Function('require', 'module', 'exports', result.outputFiles[0].text)(
		require,
		mod,
		mod.exports,
	);
	return mod.exports;
}

test('importMap rewrites imports, prefix targets, and scopes while skipping bad entries', () => {
	const { rewriteImportMap, routeModulePrefix } = loadTs('src/importMap.ts');
	const { default: StompURL } = loadTs('src/StompURL.ts');
	const { default: GenericCodec } = loadTs('src/Codecs.ts');
	const codec = new GenericCodec();

	const config = {
		directory: '/stomp/',
		codec,
		key: null,
	};
	const base = new StompURL('https://example.test/app/', codec, '/stomp/');

	assert.equal(rewriteImportMap('{not-json', base, config), '{not-json');
	assert.equal(rewriteImportMap('null', base, config), 'null');

	const prefixRoute = routeModulePrefix(new URL('https://cdn.test/pkg/'), base);
	assert.ok(prefixRoute.startsWith('/stomp/modmap/'));
	assert.ok(prefixRoute.endsWith('/'));

	const input = JSON.stringify({
		imports: {
			app: 'https://example.test/main.js',
			'pkg/': 'https://cdn.test/pkg/',
			mismatch: 'https://cdn.test/dir/',
			'mismatch/': 'https://cdn.test/file.js',
		},
		scopes: {
			'/sub/': {
				helper: './helper.js',
			},
		},
		integrity: {
			'https://example.test/main.js': 'sha384-abc',
		},
	});
	const parsed = JSON.parse(rewriteImportMap(input, base, config));
	assert.ok(parsed.imports.app.startsWith('/stomp/js:genericModule/'));
	assert.equal(parsed.imports['pkg/'], prefixRoute);
	assert.equal(parsed.imports.mismatch, 'https://cdn.test/dir/');
	assert.equal(parsed.imports['mismatch/'], 'https://cdn.test/file.js');
	assert.ok(
		parsed.scopes['/sub/'].helper.startsWith('/stomp/js:genericModule/'),
	);
	assert.equal(parsed.integrity['https://example.test/main.js'], 'sha384-abc');

	// Second pass is idempotent on already-routed entries.
	const second = JSON.parse(
		rewriteImportMap(JSON.stringify(parsed), base, config),
	);
	assert.deepEqual(second, parsed);
});

test('edgeBundleWire derives response keys and round-trips request, trailer, and manifest payloads', () => {
	const {
		PB_KEY_LEN,
		PB_RESP_XOR_MASK,
		decodeManifestPayload,
		decodePageBundleRequest,
		decodeTrailerPayload,
		deriveResponseKey,
		encodeManifestPayload,
		encodePageBundleRequest,
		encodeTrailerPayload,
		fnv1a64UrlHash,
	} = loadTs('src/edgeBundleWire.ts');

	const reqKey = new Uint8Array(PB_KEY_LEN);
	for (let i = 0; i < PB_KEY_LEN; i++) reqKey[i] = i + 1;
	const respKey = deriveResponseKey(reqKey);
	assert.equal(respKey.length, PB_KEY_LEN);
	for (let i = 0; i < PB_KEY_LEN; i++) {
		assert.equal(respKey[i], reqKey[i] ^ PB_RESP_XOR_MASK);
	}
	assert.throws(() => deriveResponseKey(new Uint8Array(4)));

	const h1 = fnv1a64UrlHash('https://example.test/a.js');
	const h2 = fnv1a64UrlHash('https://example.test/b.js');
	assert.equal(typeof h1, 'bigint');
	assert.notEqual(h1, h2);

	const encoded = encodePageBundleRequest({
		url: 'https://example.test/page',
		method: 'POST',
		headers: [['x-test', '1']],
		cacheHashes: [h1],
		body: 'hello',
		key: reqKey,
	});
	const decoded = decodePageBundleRequest(encoded.bytes);
	assert.equal(decoded.url, 'https://example.test/page');
	assert.equal(decoded.method, 'POST');
	assert.deepEqual(decoded.headers, [['x-test', '1']]);
	assert.deepEqual(decoded.cacheHashes, [h1]);
	assert.equal(new TextDecoder().decode(decoded.body), 'hello');

	const trailerBytes = encodeTrailerPayload({
		totalEntries: 12,
		edgeElapsedMs: 34,
		skippedCached: 5,
	});
	assert.deepEqual(decodeTrailerPayload(trailerBytes), {
		totalEntries: 12,
		edgeElapsedMs: 34,
		skippedCached: 5,
	});

	const urls = ['https://example.test/a.js', 'https://example.test/b.css'];
	assert.deepEqual(decodeManifestPayload(encodeManifestPayload(urls)), urls);
});
