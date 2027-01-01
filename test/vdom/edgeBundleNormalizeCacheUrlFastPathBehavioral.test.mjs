import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadEdgeBundle() {
	const outDir = join(tmpdir(), `stomp-edge-norm-${process.pid}-${Date.now()}`);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'edgeBundle.mjs');
	await esbuild.build({
		entryPoints: ['src/server/edgeBundle.ts'],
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

function refNormalize(raw) {
	try {
		const parsed = new URL(raw);
		if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
			return null;
		parsed.hash = '';
		const href = parsed.href;
		return {
			key: `${parsed.origin}\0${href}`,
			origin: parsed.origin,
			href,
		};
	} catch {
		return null;
	}
}

test('edgeBundle normalizeCacheUrl matches URL hash-stripping normalization across canonical and fallback inputs (W853)', async () => {
	const { mod, cleanup } = await loadEdgeBundle();
	try {
		const { normalizeCacheUrl } = mod;
		const inputs = [
			'https://example.com/app/main.js?v=1#frag',
			'https://example.com/app/main.js?v=1',
			'http://sub.example.org/',
			'https://example.com',
			'https://example.com/a/../b#x',
			'https://example.com/a/./b',
			'https://example.com/space here',
			'https://example.com/encoded%20ok#h',
			'https://example.com:8443/p#h',
			'https://EXAMPLE.COM/p#h',
			'https://xn--/a',
			'https://example.com/xn--in-path#f',
			'https://example.com/p?#',
			'https://example.com/p?',
			'ws://example.com/s',
			'data:text/plain,hi',
			'not-a-url',
		];
		for (const raw of inputs) {
			assert.deepEqual(
				normalizeCacheUrl(raw),
				refNormalize(raw),
				`mismatch for ${raw}`,
			);
		}
	} finally {
		cleanup();
	}
});
