import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

async function loadParseProxyConfig() {
	const result = await build({
		entryPoints: ['src/transport/proxyTunnel.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	const mod = await import(url);
	return mod.parseProxyConfig;
}

test('parseProxyConfig rejects inherited Object.prototype scheme names', async () => {
	const parseProxyConfig = await loadParseProxyConfig();
	for (const bad of ['constructor', 'toString', 'valueOf', '__proto__']) {
		assert.throws(
			() => parseProxyConfig(`${bad}://example.com:8080`),
			TypeError,
			`expected TypeError for scheme ${bad}`,
		);
	}
	assert.deepEqual(parseProxyConfig('socks5://user:pass@example.com:1080'), {
		type: 'socks5',
		host: 'example.com',
		port: 1080,
		username: 'user',
		password: 'pass',
	});
	assert.deepEqual(parseProxyConfig('http://example.com'), {
		type: 'http',
		host: 'example.com',
		port: 8080,
	});
});
