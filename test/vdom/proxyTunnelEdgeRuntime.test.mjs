import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadProxyTunnel() {
	const result = await esbuild.build({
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

test('parseProxyConfig handles IPv6 brackets, scheme defaults, and invalid inputs', async () => {
	const { parseProxyConfig } = await loadProxyTunnel();
	assert.deepEqual(parseProxyConfig('socks5://[::1]'), {
		type: 'socks5',
		host: '::1',
		port: 1080,
	});
	assert.deepEqual(parseProxyConfig('http://proxy.example'), {
		type: 'http',
		host: 'proxy.example',
		port: 8080,
	});
	assert.deepEqual(parseProxyConfig('https://proxy.example'), {
		type: 'https',
		host: 'proxy.example',
		port: 443,
	});
	assert.throws(() => parseProxyConfig('ftp://proxy.example:21'), TypeError);
	assert.throws(
		() => parseProxyConfig({ type: 'socks5', host: '   ', port: 1080 }),
		TypeError,
	);
	assert.throws(() => parseProxyConfig('not a url'), TypeError);
});

test('parseWireGuardConfig parses INI fields and rejects bad key lengths', async () => {
	const { parseWireGuardConfig } = await loadProxyTunnel();
	const key32 = Buffer.alloc(32, 7).toString('base64');
	const pub32 = Buffer.alloc(32, 9).toString('base64');
	const cfg = parseWireGuardConfig(`
# comment line
[Interface]
PrivateKey = ${key32}
Address = 10.0.0.2/32, fd00::2/128
DNS = 1.1.1.1
MTU = 1420

[Peer]
PublicKey = ${pub32}
Endpoint = wg.example:51820
PersistentKeepalive = 25
`);
	assert.equal(cfg.type, 'wireguard');
	assert.equal(cfg.address, '10.0.0.2/32');
	assert.equal(cfg.dns, '1.1.1.1');
	assert.equal(cfg.mtu, 1420);
	assert.equal(cfg.keepalive, 25);

	assert.throws(
		() =>
			parseWireGuardConfig(
				`[Interface]\nPrivateKey = short\nAddress = 10.0.0.2/32\n[Peer]\nPublicKey = ${pub32}\nEndpoint = wg.example:51820`,
			),
		TypeError,
	);
});
