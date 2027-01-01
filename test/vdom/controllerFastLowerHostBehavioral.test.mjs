import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadControllerModule() {
	const outDir = join(
		tmpdir(),
		`stomp-ctrl-fast-host-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'controller.mjs');
	await esbuild.build({
		entryPoints: ['src/controller/index.ts'],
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

function refLowerHost(raw) {
	try {
		return new URL(raw).hostname.toLowerCase();
	} catch {
		return null;
	}
}

test('controller fastLowerHost matches new URL(raw).hostname.toLowerCase() across canonical and fallback inputs (W840)', async () => {
	const { mod, cleanup } = await loadControllerModule();
	try {
		const { fastLowerHost } = mod;
		const inputs = [
			'https://example.com',
			'http://sub.example.com',
			'wss://ws.example.com/socket?token=1',
			'ws://localhost/live',
			'https://a-b.c1.example.org/path?q=1#frag',
			'https://xn--bcher-kva.example/',
			'https://example.com:8443/p',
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
			'https://',
			'http://example.com:99999/',
			'not-a-url',
		];
		for (const raw of inputs) {
			assert.equal(
				fastLowerHost(raw),
				refLowerHost(raw),
				`mismatch for ${raw}`,
			);
		}
	} finally {
		cleanup();
	}
});
