import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModule(entry, name) {
	const outDir = join(
		tmpdir(),
		`stomp-${name}-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, `${name}.mjs`);
	await esbuild.build({
		entryPoints: [entry],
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

test('server serviceWorkers: ApiError, snapshot, match, host, and setEventDelay', async () => {
	const { mod, cleanup } = await loadModule(
		'src/server/serviceWorkers.ts',
		'serviceWorkers',
	);
	try {
		const err = new mod.ApiError('SecurityError', 'blocked');
		assert.equal(err instanceof Error, true);
		assert.equal(err.errorName, 'SecurityError');
		assert.equal(err.message, 'blocked');
		assert.deepEqual(err.info, { name: 'SecurityError', message: 'blocked' });

		const sw = new mod.ServiceWorkers();
		assert.equal(sw.host('/stomp/d1/'), undefined);
		const fakeHost = { directory: '/stomp/d1/' };
		sw.setEnvironment({
			describe: () => null,
			host: (dir) => (dir === '/stomp/d1/' ? fakeHost : undefined),
		});
		assert.equal(sw.host('/stomp/d1/'), fakeHost);
		assert.equal(sw.host('/stomp/other/'), undefined);

		sw.setEventDelay(-10);
		sw.setEventDelay(0);

		assert.equal(sw.match('not-a-url'), null);
		assert.equal(sw.match('https://site.example/app'), null);

		const snap = sw.snapshot({
			id: 'r1',
			scope: 'https://site.example/',
			origin: 'https://site.example',
			updateViaCache: 'imports',
			installing: {
				id: 'v1',
				scriptURL: 'https://site.example/sw.js',
				type: 'classic',
				state: 'installing',
			},
			waiting: null,
			active: {
				id: 'v0',
				scriptURL: 'https://site.example/sw.js',
				type: 'classic',
				state: 'activated',
			},
			navigationPreload: { enabled: true, headerValue: 'true' },
			serial: 4,
		});
		assert.equal(snap.id, 'r1');
		assert.equal(snap.installing?.id, 'v1');
		assert.equal(snap.waiting, null);
		assert.equal(snap.active?.state, 'activated');
		assert.deepEqual(snap.navigationPreload, {
			enabled: true,
			headerValue: 'true',
		});
		assert.equal(snap.serial, 4);
	} finally {
		cleanup();
	}
});

test('server rewrites: siteBetween and statusEmpty', async () => {
	const { mod, cleanup } = await loadModule(
		'src/server/rewrites.ts',
		'rewrites',
	);
	try {
		assert.deepEqual(mod.statusEmpty, [101, 204, 205, 304]);
		assert.equal(
			mod.siteBetween(
				new URL('https://app.example.com/a'),
				new URL('https://app.example.com/b'),
			),
			'same-origin',
		);
		assert.equal(
			mod.siteBetween(
				new URL('https://a.example.com/'),
				new URL('https://b.example.com/'),
			),
			'same-site',
		);
		assert.equal(
			mod.siteBetween(
				new URL('http://a.example.com/'),
				new URL('https://a.example.com/'),
			),
			'cross-site',
		);
		assert.equal(
			mod.siteBetween(
				new URL('https://a.example.com/'),
				new URL('https://a.other.org/'),
			),
			'cross-site',
		);
		// private registry (github.io) separates distinct sites
		assert.equal(
			mod.siteBetween(
				new URL('https://one.github.io/'),
				new URL('https://two.github.io/'),
			),
			'cross-site',
		);
		assert.equal(
			mod.siteBetween(
				new URL('http://localhost:3000/'),
				new URL('http://localhost:8080/'),
			),
			'same-site',
		);
	} finally {
		cleanup();
	}
});
