import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadServe() {
	const outDir = join(
		tmpdir(),
		`stomp-ext-serve-guards-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'serve.mjs');
	await esbuild.build({
		stdin: {
			contents: `
				export { serveExtension } from './src/server/extensions/serve.ts';
				export { files } from './src/server/extensions/store.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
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

function installFakeCaches() {
	const prev = globalThis.caches;
	const buckets = new Map();
	const ensure = (name) => {
		if (!buckets.has(name)) buckets.set(name, new Map());
		return buckets.get(name);
	};
	globalThis.caches = {
		open: async (name) => {
			const store = ensure(name);
			return {
				match: async (url) => store.get(url)?.clone(),
				put: async (url, res) => {
					store.set(url, res);
				},
			};
		},
		delete: async (name) => buckets.delete(name),
	};
	return () => {
		if (prev === undefined) delete globalThis.caches;
		else globalThis.caches = prev;
	};
}

test('server extensions serve: serveExtension guards malformed paths, themes, disabled extensions, and accessible files', async () => {
	const restoreCaches = installFakeCaches();
	const { mod, cleanup } = await loadServe();
	try {
		const idExt = 'a'.repeat(32);
		const idTheme = 'b'.repeat(32);
		const idOff = 'c'.repeat(32);
		const enc = new TextEncoder();
		const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
		const js = enc.encode('export const ok = 1;');

		await mod.files.write(idExt, new Blob([js]), {
			'pub.js': [0, js.byteLength, js.byteLength, 0],
		});
		await mod.files.write(idTheme, new Blob([png]), {
			'bg.png': [0, png.byteLength, png.byteLength, 0],
		});

		const registry = {
			ready: async () => {},
			get: (id) => {
				if (id === idExt)
					return {
						record: { id, enabled: true, manifest: {} },
						theme: false,
					};
				if (id === idTheme)
					return {
						record: { id, enabled: true, manifest: {} },
						theme: true,
					};
				if (id === idOff)
					return {
						record: { id, enabled: false, manifest: {} },
						theme: false,
					};
				return undefined;
			},
			accessible: (_l, path, initiator) =>
				path === 'pub.js' && initiator === 'https://site.example',
		};

		// Disabled extension -> 404
		const off = await mod.serveExtension(
			registry,
			new URL(`https://${idOff}.invalid/pub.js`),
			'GET',
			[],
		);
		assert.equal(off.status, 404);

		// Malformed percent-encoding -> 404
		const badPath = await mod.serveExtension(
			registry,
			new URL(`https://${idExt}.invalid/%E0%A4%A`),
			'GET',
			[['sec-fetch-site', 'same-origin']],
		);
		assert.equal(badPath.status, 404);

		// Theme rejects scripts/HTML/SVG but allows PNG
		for (const blocked of ['bg.js', 'index.html', 'icon.svg']) {
			const res = await mod.serveExtension(
				registry,
				new URL(`https://${idTheme}.invalid/${blocked}`),
				'GET',
				[['sec-fetch-site', 'same-origin']],
			);
			assert.equal(res.status, 404);
		}
		const themePng = await mod.serveExtension(
			registry,
			new URL(`https://${idTheme}.invalid/bg.png`),
			'GET',
			[['sec-fetch-site', 'same-origin']],
		);
		assert.equal(themePng.status, 200);
		assert.deepEqual(new Uint8Array(themePng.body), png);

		// Cross-origin accessible resource succeeds with CORS header
		const pub = await mod.serveExtension(
			registry,
			new URL(`https://${idExt}.invalid/pub.js`),
			'GET',
			[['origin', 'https://site.example']],
		);
		assert.equal(pub.status, 200);
		assert.equal(
			pub.headers.some(
				([k, v]) =>
					k.toLowerCase() === 'access-control-allow-origin' && v === '*',
			),
			true,
		);

		// Missing file on own origin -> 404
		const missing = await mod.serveExtension(
			registry,
			new URL(`https://${idExt}.invalid/missing.js`),
			'GET',
			[['sec-fetch-site', 'same-origin']],
		);
		assert.equal(missing.status, 404);
	} finally {
		await mod.files.remove(idCleanupA);
		await mod.files.remove(idCleanupB);
		cleanup();
		restoreCaches();
	}
});

const idCleanupA = 'a'.repeat(32);
const idCleanupB = 'b'.repeat(32);
