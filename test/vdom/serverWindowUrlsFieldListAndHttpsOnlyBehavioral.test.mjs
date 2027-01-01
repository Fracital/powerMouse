import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const windowURLs = await loadModule('src/server/windowURLs.ts');
const { fieldList } = await loadModule('src/server/fieldList.ts');
const httpsOnly = await loadModule('src/server/httpsOnly.ts');

describe('src/server/windowURLs', () => {
	test('bypasses about:/blob:, resolves registered route readers, and returns null on invalid URL', () => {
		windowURLs.addWindowRoutes('/stomp/k1/', (url) => {
			if (!url.includes('/stomp/k1/')) return undefined;
			if (url.endsWith('/bad')) return 'not a url';
			return 'https://app.example/page';
		});
		assert.equal(windowURLs.windowURL('about:blank'), null);
		assert.equal(windowURLs.windowURL('blob:https://proxy.example/123'), null);
		assert.equal(
			windowURLs.windowURL('https://proxy.example/stomp/k1/html/x')?.href,
			'https://app.example/page',
		);
		assert.equal(
			windowURLs.windowURL('https://proxy.example/stomp/k1/bad'),
			null,
		);
	});
});

describe('src/server/fieldList', () => {
	test('returns lowercased sorted [name, value] header entries', () => {
		const headers = new Headers([
			['X-Beta', '2'],
			['Accept', 'text/html'],
			['x-alpha', '1'],
		]);
		assert.deepEqual(fieldList(headers), [
			['accept', 'text/html'],
			['x-alpha', '1'],
			['x-beta', '2'],
		]);
	});
});

describe('src/server/httpsOnly', () => {
	test('tracks upgrades, escapes HTML/script literals, and consumes one-time 32-hex offer tokens', async () => {
		httpsOnly.rememberHttpsOnlyUpgrade(
			'https://proxy.example/stomp/k1/html/a#frag',
			'http://legacy.example/',
		);
		assert.equal(
			httpsOnly.httpsOnlyUpgradeOf('https://proxy.example/stomp/k1/html/a'),
			'http://legacy.example/',
		);

		const res = httpsOnly.httpsOnlyPage(
			'http://legacy.example/path',
			'https://proxy.example/stomp/k1/html/a',
			'https://proxy.example/stomp/k1/https-only',
		);
		assert.equal(res.status, 200);
		const body = await res.text();
		assert.match(body, /<strong>legacy\.example<\/strong>/);
		const match = /body:\s*"([0-9a-f]{32})"/.exec(body);
		assert.ok(match);
		const token = match[1];
		assert.equal(httpsOnly.takeHttpsOnlyOffer(token), 'legacy.example');
		assert.equal(httpsOnly.takeHttpsOnlyOffer(token), null);
	});
});
