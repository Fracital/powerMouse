import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadUrlShape() {
	const result = await esbuild.build({
		entryPoints: ['src/urlShape.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

async function loadDnrHelpers() {
	const { fastCanonicalHost } = await loadUrlShape();
	const src = fs.readFileSync('src/server/dnr.ts', 'utf8');
	const wsStart = src.indexOf('export function webStoreRequest(');
	const wsEnd = src.indexOf('\n/** the hosts Chrome keeps');
	const hfStart = src.indexOf('function hiddenFromExtensions(');
	const hfEnd = src.indexOf('\ninterface Frame {');
	assert.ok(wsStart >= 0 && wsEnd > wsStart, 'missing webStoreRequest');
	assert.ok(hfStart >= 0 && hfEnd > hfStart, 'missing hiddenFromExtensions');
	const snippet = [
		src.slice(wsStart, wsEnd),
		`export ${src.slice(hfStart, hfEnd)}`,
	].join('\n');
	const out = await esbuild.transform(snippet, {
		loader: 'ts',
		format: 'esm',
	});
	const code = `const fastCanonicalHost = globalThis.__testFastCanonicalHost;\n${out.code}`;
	globalThis.__testFastCanonicalHost = fastCanonicalHost;
	try {
		const mod = await import(
			`data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`
		);
		return mod;
	} finally {
		delete globalThis.__testFastCanonicalHost;
	}
}

function refHiddenFromExtensions(url, extensionBase) {
	let parsed;
	try {
		parsed = new URL(url);
	} catch {
		return true;
	}
	const host = parsed.hostname;
	if (
		host === 'chromewebstore.google.com' ||
		(host === 'chrome.google.com' &&
			(parsed.pathname === '/webstore' ||
				parsed.pathname.startsWith('/webstore/')))
	)
		return true;
	if (
		host.endsWith('.invalid') &&
		!(extensionBase && url.startsWith(extensionBase))
	)
		return true;
	return false;
}

describe('src/server/dnr hiddenFromExtensions fast path', () => {
	test('matches new URL() reference across Web Store, .invalid, punycode, and non-canonical URLs', async () => {
		const { hiddenFromExtensions } = await loadDnrHelpers();
		const extBase = 'https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.invalid/';
		const cases = [
			['https://example.com/path/page.html?id=1', extBase],
			['https://cdn.example.org/assets/app.js', extBase],
			['https://chromewebstore.google.com/detail/abc', extBase],
			['https://chrome.google.com/webstore', extBase],
			['https://chrome.google.com/webstore/detail/abc', extBase],
			['https://chrome.google.com/a/../webstore', extBase],
			['https://chrome.google.com/other', extBase],
			['https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.invalid/popup.html', extBase],
			['https://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.invalid/popup.html', extBase],
			[
				'https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.invalid/popup.html',
				undefined,
			],
			['https://EXAMPLE.COM/page', extBase],
			['https://xn--/a', extBase],
			['not-a-url', extBase],
		];
		for (const [url, base] of cases) {
			assert.equal(
				hiddenFromExtensions(url, base),
				refHiddenFromExtensions(url, base),
				`mismatch for ${url} (base=${base})`,
			);
		}
	});
});
