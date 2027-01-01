import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadUrlShape() {
	const built = await esbuild.build({
		entryPoints: ['src/urlShape.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'node20',
		write: false,
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('serviceWorker dispatch and sweepBundles use fastCanonicalOrigin split matching URL semantics', async () => {
	const src = readFileSync('src/server/serviceWorker.ts', 'utf8');
	assert.match(
		src,
		/const \{ pathname, search \} = splitDispatchUrl\(request\.url\);/,
	);
	assert.match(
		src,
		/const \{ origin, pathname, search \} = splitDispatchUrl\(event\.request\.url\);/,
	);

	// Extract splitDispatchUrl from serviceWorker.ts and run it against real fastCanonicalOrigin.
	const match = src.match(
		/function splitDispatchUrl\(url: string\):[\s\S]*?(?=\nfunction dispatch\()/,
	);
	assert.ok(match, 'expected splitDispatchUrl function in serviceWorker.ts');
	const { fastCanonicalOrigin } = await loadUrlShape();
	const compiled = esbuild.transformSync(match[0], {
		loader: 'ts',
	}).code;
	const splitDispatchUrl = new Function(
		'fastCanonicalOrigin',
		`${compiled}\nreturn splitDispatchUrl;`,
	)(fastCanonicalOrigin);

	const cases = [
		'https://example.com/',
		'https://example.com/stomp/abc123/html/https://target.test/page',
		'https://example.com/stomp/inject.js?v=1234',
		'https://example.com/path?',
		'https://example.com/path?#frag',
		'https://example.com/path?a=1&b=2#frag',
		'https://example.com/path?a=1?b=2',
		'https://example.com/a/b/c#hash',
		'https://example.com/a/./b',
		'https://example.com/a/../b',
		'https://example.com/a/.',
		'https://example.com/a/..',
		'https://example.com/stomp/a/%2e%2e/b',
		'https://example.com/stomp/a/%2E/b',
		'http://localhost:8080/stomp/inject.js?v=1',
		'https://EXAMPLE.COM/Upper',
		'https://example.com/space here?q=1',
		'https://example.com/path?q="quoted"',
		'https://example.com/path\\backslash',
	];

	for (const url of cases) {
		const parsed = new URL(url);
		const actual = splitDispatchUrl(url);
		assert.deepEqual(
			actual,
			{
				origin: parsed.origin,
				pathname: parsed.pathname,
				search: parsed.search,
			},
			`mismatch for ${url}`,
		);
	}
});
