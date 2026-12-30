import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const tunnelPath = `${outDir}proxy-tunnel-decode.mjs`;

await esbuild.build({
	entryPoints: [`${root}src/transport/proxyTunnel.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: tunnelPath,
	logLevel: 'silent',
});

const { parseProxyConfig } = await import(pathToFileURL(tunnelPath).href);

test('parseProxyConfig preserves malformed percent-encoding in credentials', () => {
	const cfg = parseProxyConfig('socks5://bad%ZZuser:pass%20%E0@127.0.0.1:1080');
	assert.equal(cfg.type, 'socks5');
	assert.equal(cfg.username, 'bad%ZZuser');
	assert.equal(cfg.password, 'pass%20%E0');

	const ok = parseProxyConfig('http://u%201:p%3A2@127.0.0.1:8080');
	assert.equal(ok.username, 'u 1');
	assert.equal(ok.password, 'p:2');
});
