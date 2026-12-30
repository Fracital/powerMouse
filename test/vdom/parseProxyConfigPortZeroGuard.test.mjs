import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadParseProxyConfig() {
	const result = await esbuild.build({
		entryPoints: ['src/transport/proxyTunnel.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return (await import(url)).parseProxyConfig;
}

test('parseProxyConfig rejects port 0 and NaN in structured config', async () => {
	const parseProxyConfig = await loadParseProxyConfig();
	assert.throws(
		() => parseProxyConfig({ type: 'socks5', host: '127.0.0.1', port: 0 }),
		RangeError,
	);
	assert.throws(
		() =>
			parseProxyConfig({ type: 'http', host: '127.0.0.1', port: Number.NaN }),
		RangeError,
	);
	const ok = parseProxyConfig({
		type: 'socks5',
		host: '127.0.0.1',
		port: 1080,
	});
	assert.equal(ok.port, 1080);
});
