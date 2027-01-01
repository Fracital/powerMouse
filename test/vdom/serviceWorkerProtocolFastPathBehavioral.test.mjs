import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadServiceWorker() {
	const outDir = join(tmpdir(), `stomp-sw-proto-${process.pid}-${Date.now()}`);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'serviceWorker.mjs');
	await esbuild.build({
		entryPoints: ['src/server/serviceWorker.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		outfile: outFile,
	});
	const prevSelf = globalThis.self;
	globalThis.self = {
		addEventListener: () => {},
		location: new URL('https://proxy.test/'),
		registration: { scope: 'https://proxy.test/stomp/' },
	};
	try {
		return {
			mod: await import(pathToFileURL(outFile).href),
			cleanup: () => {
				globalThis.self = prevSelf;
				rmSync(outDir, { recursive: true, force: true });
			},
		};
	} catch (err) {
		globalThis.self = prevSelf;
		rmSync(outDir, { recursive: true, force: true });
		throw err;
	}
}

function refIsHttpOrHttps(raw) {
	try {
		const proto = new URL(raw).protocol;
		return proto === 'http:' || proto === 'https:';
	} catch {
		return false;
	}
}

test('serviceWorker isHttpOrHttpsUrl matches new URL(raw).protocol check across canonical and fallback inputs (W846)', async () => {
	const { mod, cleanup } = await loadServiceWorker();
	try {
		const { isHttpOrHttpsUrl } = mod;
		const inputs = [
			'https://example.com',
			'http://sub.example.com/path?q=1#frag',
			'https://localhost/app',
			'https://xn--bcher-kva.example/',
			'https://xn--/a',
			'https://xn--9999999999999999999999999.com/',
			'http://sub.xn--/path',
			'https://example.com/xn--in-path',
			'https://example.com:8443/p',
			'HTTPS://EXAMPLE.COM/',
			'http://127.0.0.1/a',
			'http://[::1]:8080/',
			'https://example.com./',
			'https://.example.com/',
			'https://a..example.com/',
			'https://-a.example.com/',
			'https://a-.example.com/',
			'javascript:alert(1)',
			'data:text/html,hi',
			'ws://example.com/',
			'https://',
			'http://example.com:99999/',
			'not-a-url',
		];
		for (const raw of inputs) {
			assert.equal(
				isHttpOrHttpsUrl(raw),
				refIsHttpOrHttps(raw),
				`mismatch for ${raw}`,
			);
		}
	} finally {
		cleanup();
	}
});
