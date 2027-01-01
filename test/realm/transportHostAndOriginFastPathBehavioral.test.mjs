import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);

async function loadWebTransportTrace() {
	const res = await esbuild.build({
		entryPoints: ['src/transport/webTransportTrace.ts'],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const mod = { exports: {} };
	new Function('require', 'module', 'exports', res.outputFiles[0].text)(
		require,
		mod,
		mod.exports,
	);
	return mod.exports;
}

async function loadTransparentExtractHostname() {
	const src = fs.readFileSync(
		path.resolve('src/transport/transparentHttp.ts'),
		'utf8',
	);
	const start = src.indexOf('function normalizeHost(');
	const end = src.indexOf('function registrableDomain(');
	assert.notEqual(start, -1, 'normalizeHost not found');
	assert.notEqual(end, -1, 'registrableDomain not found');
	const fnStart = src.indexOf('function fastCanonicalHost(');
	assert.notEqual(fnStart, -1, 'fastCanonicalHost not found');
	const snippet =
		src.slice(start, src.indexOf('\n}', start) + 2) +
		'\n' +
		src.slice(fnStart, end) +
		'\nexport { extractHostname };';
	const res = await esbuild.build({
		stdin: { contents: snippet, loader: 'ts', sourcefile: 'extractHost.ts' },
		format: 'cjs',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const mod = { exports: {} };
	new Function('module', 'exports', res.outputFiles[0].text)(mod, mod.exports);
	return mod.exports.extractHostname;
}

test('transparentHttp extractHostname fast path preserves exact hostname parity', async () => {
	const extractHostname = await loadTransparentExtractHostname();
	const cases = [
		['https://example.com/path?a=1#h', 'example.com'],
		['http://sub.example.com', 'sub.example.com'],
		['https://EXAMPLE.COM/path', 'example.com'],
		['https://example.com:8443/path', 'example.com'],
		['https://example.com./path', 'example.com'],
		['http://127.0.0.1:8080/x', '127.0.0.1'],
		['not-a-url', ''],
		['', ''],
	];
	for (const [input, expected] of cases) {
		assert.equal(extractHostname(input), expected, input);
	}
});

test('webTransportTrace originOf fast path preserves exact origin parity', async () => {
	const { originOf } = await loadWebTransportTrace();
	const cases = [
		['https://example.com/wt?a=1#h', 'https://example.com'],
		['http://sub.example.com', 'http://sub.example.com'],
		['https://EXAMPLE.COM/path', 'https://example.com'],
		['https://example.com:443/path', 'https://example.com'],
		['https://example.com:8443/path', 'https://example.com:8443'],
		['http://127.0.0.1:8080/x', 'http://127.0.0.1:8080'],
		['https://example.com./path', 'https://example.com.'],
		[new URL('https://example.com/u'), 'https://example.com'],
		['not-a-url', '(not a URL)'],
		['', '(not a URL)'],
	];
	for (const [input, expected] of cases) {
		assert.equal(originOf(input), expected, String(input));
	}
});
