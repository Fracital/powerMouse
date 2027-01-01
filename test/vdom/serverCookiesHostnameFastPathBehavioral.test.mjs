import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadCookiesModule() {
	const outDir = join(
		tmpdir(),
		`stomp-cookies-host-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'cookies.mjs');
	await esbuild.build({
		entryPoints: ['src/server/Cookies.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'es2022',
		outfile: outFile,
	});
	return {
		mod: await import(pathToFileURL(outFile).href),
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('fastHostnameOf matches new URL(origin).hostname across canonical and fallback inputs (P772)', async () => {
	const { mod, cleanup } = await loadCookiesModule();
	try {
		const { fastHostnameOf } = mod;
		const inputs = [
			'https://example.com',
			'http://sub.example.com',
			'https://a-b.c1.example.org/path?q=1#frag',
			'http://localhost/foo',
			'https://localhost?x=1',
			'https://xn--bcher-kva.example/',
			'https://example.com:8443/p',
			'https://example.com:443',
			'https://EXAMPLE.COM',
			'https://user:pass@example.com',
			'http://127.0.0.1/a',
			'http://0x7f.0.0.1/',
			'http://[::1]:8080/',
			'https://example.com./',
			'https://.example.com/',
			'https://a..example.com/',
			'https://-a.example.com/',
			'https://a-.example.com/',
			'ws://example.com/',
			'ftp://example.com/',
		];
		for (const origin of inputs) {
			assert.equal(
				fastHostnameOf(origin),
				new URL(origin).hostname,
				`mismatch for ${origin}`,
			);
		}
		for (const bad of ['https://', 'http://example.com:99999/', 'not-a-url']) {
			assert.throws(() => fastHostnameOf(bad));
		}
	} finally {
		cleanup();
	}
});
