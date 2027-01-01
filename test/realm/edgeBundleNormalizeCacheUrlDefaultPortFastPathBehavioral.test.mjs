import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadEdgeBundle() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w1029-beh-'));
	const out = path.join(dir, 'edgeBundle.mjs');
	await build({
		entryPoints: ['src/server/edgeBundle.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const mod = await import(pathToFileURL(out).href);
	return { dir, mod };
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

test('normalizeCacheUrl matches URL parser across default ports, custom ports, hashes, and rejected schemes', async () => {
	const { dir, mod } = await loadEdgeBundle();
	try {
		const cases = [
			'https://example.com:443/app/main.js#hash',
			'https://example.com:443/path?a=1&b=2',
			'https://example.com:443',
			'https://example.com:443#frag',
			'http://example.com:80/index.html',
			'http://example.com:80',
			'https://example.com:8443/api/v1?ok=1#top',
			'http://example.com:8080/a/b',
			'https://example.com/plain',
			'https://example.com/a/../b',
			'ws://example.com/socket',
			'wss://example.com:443/socket',
			'ftp://example.com/file',
			'hxyz://example.com:80/foo',
			'hxyzs://example.com:443/foo',
			'not-a-url',
		];
		for (const raw of cases) {
			assert.deepEqual(
				mod.normalizeCacheUrl(raw),
				refNormalize(raw),
				`mismatch for ${raw}`,
			);
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
