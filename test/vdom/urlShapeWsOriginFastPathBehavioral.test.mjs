import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const rootDir = fileURLToPath(new URL('../..', import.meta.url));

function loadUrlShape() {
	const src = readFileSync(`${rootDir}/src/urlShape.ts`, 'utf8');
	const js = ts.transpileModule(src, {
		compilerOptions: {
			module: ts.ModuleKind.CommonJS,
			target: ts.ScriptTarget.ES2022,
		},
	}).outputText;
	const exports = {};
	new Function('exports', js)(exports);
	return exports;
}

test('fastCanonicalOrigin supports canonical ws/wss while keeping guards and canonicalHttpSpan http-only', () => {
	const { canonicalHttpSpan, fastCanonicalHost, fastCanonicalOrigin } =
		loadUrlShape();

	// canonical ws/wss
	assert.equal(
		fastCanonicalOrigin('wss://live.example.com/socket?a=1#h'),
		'wss://live.example.com',
	);
	assert.equal(
		fastCanonicalOrigin('ws://live.example.com'),
		'ws://live.example.com',
	);
	assert.equal(
		fastCanonicalOrigin('wss://sub-1.example.org/ws'),
		'wss://sub-1.example.org',
	);

	// canonicalHttpSpan and fastCanonicalHost remain strictly http/https
	assert.equal(canonicalHttpSpan('wss://live.example.com/socket'), 0);
	assert.equal(fastCanonicalHost('ws://live.example.com/socket'), null);

	// default/explicit ports, uppercase, userinfo, IPv4, punycode, hyphens, empty labels -> null
	for (const url of [
		'wss://live.example.com:443/ws',
		'ws://live.example.com:80/ws',
		'wss://live.example.com:8443/ws',
		'WSS://LIVE.EXAMPLE.COM/ws',
		'wss://user:pass@live.example.com/ws',
		'ws://127.0.0.1/ws',
		'wss://xn--bcher-kva.example/ws',
		'wss://xn--/ws',
		'wss://-bad.example.com/ws',
		'wss://bad-.example.com/ws',
		'wss://a..example.com/ws',
		'https://-bad.example.com/',
		'https://bad-.example.com/',
		'https://a..example.com/',
	]) {
		assert.equal(fastCanonicalOrigin(url), null, `expected null for ${url}`);
	}
});
