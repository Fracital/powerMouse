import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadClientHints() {
	const outDir = join(
		tmpdir(),
		`stomp-ch-policy-retry-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'clientHints.mjs');
	await esbuild.build({
		entryPoints: ['src/server/clientHints.ts'],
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

test('server clientHints: browserPolicy, syncXHRBlocked, applyMeta, and criticalRetry', async () => {
	const { mod, cleanup } = await loadClientHints();
	try {
		// browserPolicy suppresses sync-xhr=(), emits other disabled features
		const doc = {
			topLevel: true,
			allFeatures: new Map([
				['sync-xhr', false],
				['camera', false],
				['microphone', true],
				['geolocation', false],
			]),
			enabled: new Set(),
			delegated: new Map(),
		};
		assert.equal(mod.syncXHRBlocked(doc), true);
		assert.equal(mod.browserPolicy(doc), 'camera=(), geolocation=()');

		const openDoc = {
			topLevel: false,
			allFeatures: new Map([['sync-xhr', true]]),
			enabled: new Set(),
			delegated: new Map(),
		};
		assert.equal(mod.syncXHRBlocked(openDoc), false);
		assert.equal(mod.browserPolicy(openDoc), null);

		// applyMeta is a no-op on subframes and applies accept-ch on top-level
		const html =
			'<meta http-equiv="Accept-CH" content="Sec-CH-UA-Platform, Viewport-Width">';
		mod.applyMeta(openDoc, html);
		assert.equal(openDoc.enabled.size, 0);
		mod.applyMeta(doc, html);
		assert.equal(doc.enabled.has('sec-ch-ua-platform'), true);
		assert.equal(doc.enabled.has('viewport-width'), true);

		// criticalRetry checks accepted && !sent
		assert.equal(
			mod.criticalRetry(null, new Set(['viewport-width']), new Set()),
			false,
		);
		assert.equal(
			mod.criticalRetry(
				'Sec-CH-UA-Platform, Viewport-Width',
				new Set(['viewport-width']),
				new Set(['viewport-width']),
			),
			false,
		);
		assert.equal(
			mod.criticalRetry(
				'Sec-CH-UA-Platform, Viewport-Width',
				new Set(['viewport-width']),
				new Set(),
			),
			true,
		);
	} finally {
		cleanup();
	}
});
