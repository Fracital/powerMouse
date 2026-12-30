import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const dec = new TextDecoder();

async function loadProxyTunnel() {
	const result = await esbuild.build({
		entryPoints: ['src/transport/proxyTunnel.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('buildHttpConnectRequest normalizes bracketed IPv6 and rejects invalid host/port', async () => {
	const mod = await loadProxyTunnel();
	const proxy = { type: 'http', host: 'proxy.example', port: 8080 };

	const ipv6Req = dec.decode(mod.buildHttpConnectRequest(proxy, '[::1]', 443));
	assert.ok(ipv6Req.startsWith('CONNECT [::1]:443 HTTP/1.1\r\n'), ipv6Req);
	assert.ok(ipv6Req.includes('Host: [::1]:443\r\n'), ipv6Req);

	const ipv6Bare = dec.decode(
		mod.buildHttpConnectRequest(proxy, '2001:db8::1', 8443),
	);
	assert.ok(
		ipv6Bare.startsWith('CONNECT [2001:db8::1]:8443 HTTP/1.1\r\n'),
		ipv6Bare,
	);

	assert.throws(() => mod.buildHttpConnectRequest(proxy, '', 443), TypeError);
	assert.throws(() => mod.buildHttpConnectRequest(proxy, '[]', 443), TypeError);
	assert.throws(
		() => mod.buildHttpConnectRequest(proxy, 'a.com\r\nX-Evil: 1', 443),
		TypeError,
	);

	for (const badPort of [0, -1, 65536, 443.5, NaN, Infinity]) {
		assert.throws(
			() => mod.buildHttpConnectRequest(proxy, 'example.com', badPort),
			RangeError,
		);
	}
});
