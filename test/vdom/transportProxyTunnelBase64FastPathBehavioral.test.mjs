import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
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

test('buildHttpConnectRequest encodes Basic proxy credentials cleanly via shared encodeBase64', async () => {
	const { buildHttpConnectRequest } = await loadModule();
	const decoder = new TextDecoder();

	// Without credentials
	const plain = decoder.decode(
		buildHttpConnectRequest(
			{ scheme: 'http', host: 'proxy.example', port: 8080 },
			'target.example',
			443,
		),
	);
	assert.equal(
		plain,
		'CONNECT target.example:443 HTTP/1.1\r\nHost: target.example:443\r\n\r\n',
	);

	// ASCII, UTF-8, and long credentials match Buffer base64
	for (const [username, password] of [
		['alice', 's3cr3t'],
		['user', '\u00e9\u4e2d\u{1f600}'],
		['long_user', 'k'.repeat(2048)],
	]) {
		const out = decoder.decode(
			buildHttpConnectRequest(
				{
					scheme: 'http',
					host: 'proxy.example',
					port: 8080,
					username,
					password,
				},
				'target.example',
				443,
			),
		);
		const expected = Buffer.from(`${username}:${password}`, 'utf8').toString(
			'base64',
		);
		assert.ok(
			out.includes(`Proxy-Authorization: Basic ${expected}\r\n`),
			`missing expected Basic header for username=${username}`,
		);
	}
});
