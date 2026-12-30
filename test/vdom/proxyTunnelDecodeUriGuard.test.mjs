import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

async function loadModule() {
	const result = await build({
		entryPoints: ['src/transport/proxyTunnel.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('parseProxyConfig handles malformed percent-encoding in credentials without URIError', async () => {
	const { parseProxyConfig } = await loadModule();
	const cfg = parseProxyConfig('socks5://user%zz:pass%1@127.0.0.1:1080');
	assert.equal(cfg.type, 'socks5');
	assert.equal(cfg.username, 'user%zz');
	assert.equal(cfg.password, 'pass%1');

	const ok = parseProxyConfig('socks5://alice%40example:p%3Ass@127.0.0.1:1080');
	assert.equal(ok.username, 'alice@example');
	assert.equal(ok.password, 'p:ss');
});
