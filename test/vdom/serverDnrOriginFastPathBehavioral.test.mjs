import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadDnrModule() {
	const outDir = join(
		tmpdir(),
		`stomp-dnr-origin-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'dnr.mjs');
	await esbuild.build({
		entryPoints: ['src/server/dnr.ts'],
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

function refOriginOf(url) {
	try {
		const origin = new URL(url).origin;
		return origin === 'null' ? null : origin;
	} catch {
		return null;
	}
}

test('dnr originOf matches URL origin semantics across canonical and fallback inputs (W837)', async () => {
	const { mod, cleanup } = await loadDnrModule();
	try {
		const { originOf } = mod;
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
			'data:text/plain,hello',
			'blob:https://example.com/123',
			'file:///tmp/x',
			'https://',
			'http://example.com:99999/',
			'not-a-url',
		];
		for (const url of inputs) {
			assert.equal(originOf(url), refOriginOf(url), `mismatch for ${url}`);
		}
	} finally {
		cleanup();
	}
});
