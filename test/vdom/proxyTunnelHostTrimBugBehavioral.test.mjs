import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadProxyTunnel() {
	const outDir = join(
		tmpdir(),
		`stomp-proxy-tunnel-trim-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'proxyTunnel.mjs');
	await esbuild.build({
		entryPoints: ['src/transport/proxyTunnel.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		outfile: outFile,
	});
	return {
		mod: await import(pathToFileURL(outFile).href),
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('parseProxyConfig: trims whitespace before stripping IPv6 brackets', async () => {
	const { mod, cleanup } = await loadProxyTunnel();
	try {
		assert.equal(
			mod.parseProxyConfig({ type: 'socks5', host: ' [::1] ' }).host,
			'::1',
		);
		assert.equal(
			mod.parseProxyConfig({
				type: 'http',
				host: '\t[2001:db8::1]\n',
				port: 8080,
			}).host,
			'2001:db8::1',
		);
		assert.equal(
			mod.parseProxyConfig({ type: 'socks5', host: '[::1]' }).host,
			'::1',
		);
		assert.equal(
			mod.parseProxyConfig({ type: 'https', host: '  proxy.example  ' }).host,
			'proxy.example',
		);
		assert.throws(
			() => mod.parseProxyConfig({ type: 'socks5', host: '   ' }),
			TypeError,
		);
		assert.throws(
			() => mod.parseProxyConfig({ type: 'socks5', host: ' [] ' }),
			TypeError,
		);
	} finally {
		cleanup();
	}
});
