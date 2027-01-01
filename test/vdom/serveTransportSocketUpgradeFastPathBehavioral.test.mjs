import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadServeTransport() {
	const outDir = join(
		tmpdir(),
		`stomp-serve-upgrade-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'serveTransport.mjs');
	await esbuild.build({
		entryPoints: ['src/transport/serveTransport.ts'],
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

test('upgradedSocketURL upgrades matching ws->wss and short-circuits non-upgrade schemes (W860)', async () => {
	const { mod, cleanup } = await loadServeTransport();
	try {
		const { upgradedSocketURL } = mod;
		const hdr = (val) => [['$stomp$upgrade', val]];

		// Matching ws -> wss upgrades
		assert.equal(
			upgradedSocketURL(
				'ws://example.com/s?a=1',
				hdr('wss://example.com/s?a=1'),
			),
			'wss://example.com/s?a=1',
		);
		assert.equal(
			upgradedSocketURL(
				'WS://EXAMPLE.COM:80/s?a=1',
				hdr('WSS://example.com/s?a=1'),
			),
			'wss://example.com/s?a=1',
		);
		// Leading whitespace still handled via URL parser fallback
		assert.equal(
			upgradedSocketURL(' ws://example.com/s', hdr(' wss://example.com/s')),
			'wss://example.com/s',
		);

		// Already wss:// or target not wss:// short-circuits cleanly
		assert.equal(
			upgradedSocketURL('wss://example.com/s', hdr('wss://example.com/s')),
			'wss://example.com/s',
		);
		assert.equal(
			upgradedSocketURL('ws://example.com/s', hdr('ws://example.com/s')),
			'ws://example.com/s',
		);
		assert.equal(
			upgradedSocketURL('ws://example.com/s', hdr('https://example.com/s')),
			'ws://example.com/s',
		);
		assert.equal(
			upgradedSocketURL('ws://example.com/s', hdr('wss://other.com/s')),
			'ws://example.com/s',
		);
		assert.equal(
			upgradedSocketURL('ws://example.com/s', []),
			'ws://example.com/s',
		);
	} finally {
		cleanup();
	}
});
