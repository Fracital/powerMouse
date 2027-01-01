import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

let harnessId = 0;

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { parseHsts, ipLiteral, hstsURL } from './src/server/hsts.ts';
				export {
					HTTPS_ONLY_ROUTE,
					rememberHttpsOnlyUpgrade,
					httpsOnlyUpgradeOf,
					httpsOnlyPage,
					takeHttpsOnlyOffer,
				} from './src/server/httpsOnly.ts';
			`,
			resolveDir: rootDir,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code, 'utf8').toString('base64') +
		`#${++harnessId}`;
	return await import(url);
}

test('parseHsts, ipLiteral, and hstsURL cover RFC 6797 edge cases', async () => {
	const { parseHsts, ipLiteral, hstsURL } = await loadModules();

	assert.deepEqual(parseHsts('; max-age=0003600; preload;'), {
		maxAge: 3600,
		includeSubDomains: false,
	});
	assert.deepEqual(parseHsts('max-age=0; includeSubDomains'), {
		maxAge: 0,
		includeSubDomains: true,
	});
	assert.equal(parseHsts('max-age=1.5'), null);
	assert.equal(parseHsts('max-age=-10'), null);
	assert.equal(parseHsts('max-age='), null);
	assert.equal(parseHsts('max-age=60, max-age=60'), null);
	assert.equal(parseHsts('max-age=60; includeSubDomains=true'), null);
	assert.equal(
		parseHsts('max-age=60; includeSubDomains; includeSubDomains'),
		null,
	);

	assert.equal(ipLiteral('192.168.1.1'), true);
	assert.equal(ipLiteral('[2001:db8::1]'), true);
	assert.equal(ipLiteral('123.example.com'), false);
	assert.equal(ipLiteral('localhost'), false);

	assert.equal(
		hstsURL(new URL('http://example.com:80/a')).href,
		'https://example.com/a',
	);
	assert.equal(
		hstsURL(new URL('http://example.com:8080/a')).href,
		'https://example.com:8080/a',
	);
	assert.equal(
		hstsURL(new URL('ws://example.com:80/s')).href,
		'wss://example.com/s',
	);
	assert.equal(
		hstsURL(new URL('ws://example.com:8443/s')).href,
		'wss://example.com:8443/s',
	);
	assert.equal(
		hstsURL(new URL('https://example.com/a')).href,
		'https://example.com/a',
	);
});

test('httpsOnly strips hashes, evicts past 64 upgrades, and consumes single-use tokens', async () => {
	const {
		HTTPS_ONLY_ROUTE,
		rememberHttpsOnlyUpgrade,
		httpsOnlyUpgradeOf,
		httpsOnlyPage,
		takeHttpsOnlyOffer,
	} = await loadModules();

	assert.equal(HTTPS_ONLY_ROUTE, 'https-only');
	assert.equal(httpsOnlyUpgradeOf('https://proxy.test/missing'), null);

	rememberHttpsOnlyUpgrade(
		'https://proxy.test/stomp/html/a#first',
		'http://example.com/a',
	);
	assert.equal(
		httpsOnlyUpgradeOf('https://proxy.test/stomp/html/a#second'),
		'http://example.com/a',
	);

	// Push past MOST (64) to evict the oldest entry.
	for (let i = 0; i < 65; i++) {
		rememberHttpsOnlyUpgrade(
			`https://proxy.test/stomp/html/item-${i}`,
			`http://item-${i}.example/`,
		);
	}
	assert.equal(httpsOnlyUpgradeOf('https://proxy.test/stomp/html/a'), null);
	assert.equal(
		httpsOnlyUpgradeOf('https://proxy.test/stomp/html/item-64'),
		'http://item-64.example/',
	);

	const res = httpsOnlyPage(
		'http://insecure.example/path',
		'/stomp/html/insecure',
		'/stomp/https-only',
	);
	assert.equal(res.status, 200);
	assert.equal(res.headers.get('cache-control'), 'no-store');
	const html = await res.text();
	assert.ok(html.includes('insecure.example'));
	const tokenMatch = /body: "([0-9a-f]{32})"/.exec(html);
	assert.ok(tokenMatch, 'expected 32-hex offer token');
	assert.equal(takeHttpsOnlyOffer(tokenMatch[1]), 'insecure.example');
	// Single-use token is spent.
	assert.equal(takeHttpsOnlyOffer(tokenMatch[1]), null);
	assert.equal(takeHttpsOnlyOffer('nonexistent'), null);
});
