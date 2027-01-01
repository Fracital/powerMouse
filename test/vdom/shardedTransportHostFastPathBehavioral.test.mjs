import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadFastUrlHost() {
	const src = fs.readFileSync('src/transport/ShardedTransport.ts', 'utf8');
	const start = src.indexOf('function fastUrlHost(');
	assert.ok(start > 0, 'could not locate fastUrlHost');
	const code = `${src.slice(start)}\nexport { fastUrlHost };`;
	const transformed = await esbuild.transform(code, { loader: 'ts' });
	const b64 = Buffer.from(transformed.code).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

test('ShardedTransport fastUrlHost matches URL.host across ws/wss/http/https and fallback cases', async () => {
	const { fastUrlHost } = await loadFastUrlHost();

	const urls = [
		'wss://rtc.example.com:8443/ice',
		'wss://rtc.example.com:443/ice',
		'ws://rtc.example.com:80/ice',
		'ws://rtc.example.com:8080/ice',
		'https://api.example.org/v1?x=1#h',
		'http://api.example.org:8080/v1',
		'http://api.example.org:80/v1',
		'https://api.example.org:443/v1',
		'wss://RTC.EXAMPLE.COM:8443/ice',
		'wss://127.0.0.1:8443/ice',
		'wss://[::1]:8443/ice',
		'wss://user:pass@example.com:8443/ice',
		'wss://example.com:08443/ice',
		'https://example.com./path',
		'ftp://example.com:21/file',
	];

	for (const url of urls) {
		assert.equal(fastUrlHost(url), new URL(url).host, `mismatch for ${url}`);
	}
	assert.throws(() => fastUrlHost('not-a-url'), TypeError);
	assert.throws(() => fastUrlHost('wss://example.com:99999/'), TypeError);
});
