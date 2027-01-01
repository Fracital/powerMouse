import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadDeriveHelpers() {
	const src = fs.readFileSync('src/transport/localNetwork.ts', 'utf8');
	const start = src.indexOf('function fastCanonicalSchemeEnd(');
	const end = src.indexOf('async function probeHealth(');
	assert.ok(start !== -1 && end > start);
	const snippet = `${src.slice(start, end)}\nexport { deriveHttpUrlFromWispUrl, deriveWsUrlFromHttpUrl };`;
	const result = await esbuild.build({
		stdin: {
			contents: snippet,
			loader: 'ts',
			resolveDir: process.cwd(),
		},
		bundle: false,
		format: 'esm',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('deriveHttpUrlFromWispUrl and deriveWsUrlFromHttpUrl match URL across canonical and fallback cases', async () => {
	const { deriveHttpUrlFromWispUrl, deriveWsUrlFromHttpUrl } =
		await loadDeriveHelpers();
	const httpCases = [
		['ws://wisp.example/wisp/', 'http://wisp.example'],
		['wss://wisp.example/wisp/?a=1#h', 'https://wisp.example'],
		['http://api.example/health', 'http://api.example'],
		['https://api.example', 'https://api.example'],
		['ws://127.0.0.1:8080/wisp/', 'http://127.0.0.1:8080'],
		['WSS://EXAMPLE.COM/wisp/', 'https://example.com'],
		['https://xn--99999999/a', null],
		['https://xn--bcher-kva.example/a', 'https://xn--bcher-kva.example'],
		['ftp://example.com/', null],
	];
	for (const [input, expected] of httpCases) {
		assert.equal(deriveHttpUrlFromWispUrl(input), expected, input);
	}

	const wsCases = [
		['http://api.example/health', 'ws://api.example/wisp/'],
		['https://api.example', 'wss://api.example/wisp/'],
		['ws://wisp.example/wisp/', 'ws://wisp.example/wisp/'],
		['wss://wisp.example/wisp/', 'wss://wisp.example/wisp/'],
		['http://127.0.0.1:8080/health', 'ws://127.0.0.1:8080/wisp/'],
		['https://xn--99999999/a', null],
		['ftp://example.com/', null],
	];
	for (const [input, expected] of wsCases) {
		assert.equal(deriveWsUrlFromHttpUrl(input), expected, input);
	}
});
