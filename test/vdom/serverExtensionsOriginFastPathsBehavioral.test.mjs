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

test('server/extensions serve, contentScripts, and registry reuse fastCanonicalOrigin safely', async () => {
	const serveSrc = readFileSync('src/server/extensions/serve.ts', 'utf8');
	const csSrc = readFileSync('src/server/extensions/contentScripts.ts', 'utf8');
	const regSrc = readFileSync('src/server/extensions/registry.ts', 'utf8');

	assert.match(serveSrc, /const fast = fastCanonicalOrigin\(referer\);/);
	assert.match(
		csSrc,
		/doc\.url\.length > 0 && doc\.url\.charCodeAt\(0\) === 104\s*\?\s*fastCanonicalOrigin\(doc\.url\)\s*:\s*null;/,
	);
	assert.match(regSrc, /let origin = fastCanonicalOrigin\(url\);/);

	const { fastCanonicalOrigin } = await loadUrlShape();
	const cases = [
		'https://example.com/path?a=1',
		'http://sub.example.org/',
		'http://localhost:8080/page',
		'ws://example.com/socket',
		'wss://ws.example.com/live',
		'ftp://files.example.com/a',
		'https://EXAMPLE.COM/path',
	];

	for (const url of cases) {
		const parsed = new URL(url);
		const fastOrigin = fastCanonicalOrigin(url);
		if (fastOrigin !== null) {
			assert.equal(fastOrigin, parsed.origin, `origin mismatch for ${url}`);
		}
		const isHttpFast =
			url.length > 0 && url.charCodeAt(0) === 104
				? fastCanonicalOrigin(url) !== null
				: false;
		if (isHttpFast) {
			assert.ok(
				parsed.protocol === 'http:' || parsed.protocol === 'https:',
				`non-http URL accepted by contentScripts fast path: ${url}`,
			);
		}
	}
});
