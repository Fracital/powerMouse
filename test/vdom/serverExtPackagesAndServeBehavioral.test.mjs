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

const ID = 'abcdefghijklmnopabcdefghijklmnop';

test('server extensions packages: webStoreId, webStoreDownload, and readUnpacked', async () => {
	const { mod, cleanup } = await loadModule(
		'src/server/extensions/packages.ts',
		'extPackages',
	);
	try {
		assert.equal(mod.webStoreId(ID), ID);
		assert.equal(
			mod.webStoreId(`https://chromewebstore.google.com/detail/foo/${ID}`),
			ID,
		);
		assert.equal(
			mod.webStoreId(`https://chrome.google.com/webstore/detail/foo/${ID}`),
			ID,
		);
		assert.equal(
			mod.webStoreId(
				`https://clients2.google.com/service/update2/crx?x=id%3D${ID}%26uc`,
			),
			ID,
		);
		assert.equal(mod.webStoreId('https://example.com/detail/' + ID), null);
		assert.equal(mod.webStoreId('not-a-url'), null);

		const dl = mod.webStoreDownload(ID, '135.0.0.0');
		assert.ok(dl.includes('prodversion=135.0.0.0'));
		assert.ok(dl.includes(`x=id%3D${ID}%26uc`));

		// rooted inside a single subfolder
		const enc = new TextEncoder();
		const manifestBytes = enc.encode(
			JSON.stringify({
				manifest_version: 3,
				name: 'Unpacked',
				version: '1.0',
			}),
		);
		const pkg = await mod.readUnpacked(
			{
				'wrap/manifest.json': manifestBytes.buffer.slice(
					manifestBytes.byteOffset,
					manifestBytes.byteOffset + manifestBytes.byteLength,
				),
				'wrap/bg.js': enc.encode('console.log(1)').buffer,
			},
			'unpacked.zip',
		);
		assert.equal(pkg.manifest.name, 'Unpacked');
		assert.ok(pkg.index['manifest.json']);
		assert.ok(pkg.index['bg.js']);
		assert.match(pkg.id, /^[a-p]{32}$/);

		await assert.rejects(
			() => mod.readUnpacked({ 'empty.txt': new ArrayBuffer(1) }, 'bad.zip'),
			/no manifest\.json/,
		);
	} finally {
		cleanup();
	}
});

test('server extensions serve: backgroundPage, staticImports, serveExtension, and extensionTransport', async () => {
	const { mod, cleanup } = await loadModule(
		'src/server/extensions/serve.ts',
		'extServe',
	);
	try {
		const bg = mod.backgroundPage(['a.js', 'dir/b"c.js']);
		assert.ok(bg.includes('<script src="/a.js"></script>'));
		assert.ok(bg.includes('<script src="/dir/b&quot;c.js"></script>'));

		const imports = mod.staticImports(`
			importScripts('a.js', chrome.runtime.getURL('sub/b.js'));
			importScripts(computed());
			importScripts('a.js', browser.runtime.getURL('/c.js'));
		`);
		assert.deepEqual(imports, ['a.js', '/sub/b.js', '/c.js']);

		const registry = {
			ready: async () => {},
			get: (extId) =>
				extId === ID
					? {
							record: {
								id: ID,
								enabled: true,
								manifest: { background: { scripts: ['bg.js'] } },
							},
							theme: false,
						}
					: undefined,
			accessible: () => false,
		};

		const notExt = await mod.serveExtension(
			registry,
			new URL('https://example.com/a.js'),
			'GET',
			[],
		);
		assert.equal(notExt.status, 404);

		const badMethod = await mod.serveExtension(
			registry,
			new URL(`https://${ID}.invalid/a.js`),
			'POST',
			[['sec-fetch-site', 'same-origin']],
		);
		assert.equal(badMethod.status, 405);

		const blocked = await mod.serveExtension(
			registry,
			new URL(`https://${ID}.invalid/secret.js`),
			'GET',
			[['origin', 'https://evil.example']],
		);
		assert.equal(blocked.status, 404);

		const bgRes = await mod.serveExtension(
			registry,
			new URL(`https://${ID}.invalid/_generated_background_page.html`),
			'GET',
			[['sec-fetch-site', 'same-origin']],
		);
		assert.equal(bgRes.status, 200);
		assert.ok(String(bgRes.body).includes('/bg.js'));

		const headRes = await mod.serveExtension(
			registry,
			new URL(`https://${ID}.invalid/_generated_background_page.html`),
			'HEAD',
			[['sec-fetch-site', 'same-origin']],
		);
		assert.equal(headRes.status, 200);
		assert.equal(headRes.body, '');

		let innerCalled = 0;
		const wrapped = mod.extensionTransport(
			{
				init: async () => {},
				ready: true,
				connect: () => [() => {}, () => {}],
				request: async () => {
					innerCalled++;
					return { status: 200, statusText: 'OK', headers: [], body: 'ok' };
				},
			},
			registry,
		);
		await assert.rejects(
			() =>
				wrapped.request(new URL(`http://${ID}.invalid/a.js`), 'GET', null, []),
			/https only/,
		);
		const normal = await wrapped.request(
			new URL('https://example.com/'),
			'GET',
			null,
			[],
		);
		assert.equal(normal.status, 200);
		assert.equal(innerCalled, 1);
	} finally {
		cleanup();
	}
});
