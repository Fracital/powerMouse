import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import esbuild from 'esbuild';

let instanceSeq = 0;

async function loadModule(relPath, stubs = {}) {
	const seq = ++instanceSeq;
	const absEntry = path.resolve(relPath);
	const plugin = {
		name: 'stub-loader',
		setup(build) {
			build.onResolve({ filter: /.*/ }, (args) => {
				if (Object.prototype.hasOwnProperty.call(stubs, args.path)) {
					return { path: args.path, namespace: 'stub' };
				}
				return null;
			});
			build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => ({
				contents: stubs[args.path],
				loader: 'js',
			}));
		},
	};
	const built = await esbuild.build({
		stdin: {
			contents: `// instance ${seq}\nexport * from ${JSON.stringify(absEntry)};\n`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [plugin],
	});
	const code = built.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${seq}`;
	return import(url);
}

function makeStoredZip(entries) {
	const enc = new TextEncoder();
	const locals = [];
	const centrals = [];
	let offset = 0;
	for (const [name, content] of entries) {
		const nameBytes = enc.encode(name);
		const data = content instanceof Uint8Array ? content : enc.encode(content);
		const local = new Uint8Array(30 + nameBytes.length + data.length);
		const ldv = new DataView(local.buffer);
		ldv.setUint32(0, 0x04034b50, true);
		ldv.setUint16(4, 20, true);
		ldv.setUint32(18, data.length, true);
		ldv.setUint32(22, data.length, true);
		ldv.setUint16(26, nameBytes.length, true);
		local.set(nameBytes, 30);
		local.set(data, 30 + nameBytes.length);
		locals.push(local);

		const cd = new Uint8Array(46 + nameBytes.length);
		const cdv = new DataView(cd.buffer);
		cdv.setUint32(0, 0x02014b50, true);
		cdv.setUint16(4, 20, true);
		cdv.setUint16(6, 20, true);
		cdv.setUint32(20, data.length, true);
		cdv.setUint32(24, data.length, true);
		cdv.setUint16(28, nameBytes.length, true);
		cdv.setUint32(42, offset, true);
		cd.set(nameBytes, 46);
		centrals.push(cd);
		offset += local.length;
	}
	const cdSize = centrals.reduce((s, c) => s + c.length, 0);
	const eocd = new Uint8Array(22);
	const edv = new DataView(eocd.buffer);
	edv.setUint32(0, 0x06054b50, true);
	edv.setUint16(8, entries.length, true);
	edv.setUint16(10, entries.length, true);
	edv.setUint32(12, cdSize, true);
	edv.setUint32(16, offset, true);
	const total = offset + cdSize + eocd.length;
	const out = new Uint8Array(total);
	let at = 0;
	for (const part of [...locals, ...centrals, eocd]) {
		out.set(part, at);
		at += part.length;
	}
	return out;
}

test('extensions/packages covers webStoreId, webStoreDownload, readUnpacked, and readPackage edges', async () => {
	const mod = await loadModule('src/server/extensions/packages.ts');
	const id = 'abcdefghijklmnopabcdefghijklmnop';

	// webStoreId parsing.
	assert.equal(mod.webStoreId(` ${id} `), id);
	assert.equal(
		mod.webStoreId(`https://chromewebstore.google.com/detail/slug/${id}?hl=en`),
		id,
	);
	assert.equal(
		mod.webStoreId(`https://chrome.google.com/webstore/detail/slug/${id}`),
		id,
	);
	assert.equal(
		mod.webStoreId(
			`https://clients2.google.com/service/update2/crx?x=id%3D${id}%26uc`,
		),
		id,
	);
	assert.equal(mod.webStoreId(`https://chrome.google.com/other/${id}`), null);
	assert.equal(mod.webStoreId(`https://evil.com/detail/${id}`), null);
	assert.equal(mod.webStoreId('A'.repeat(32)), null);
	assert.equal(mod.webStoreId('not a url'), null);

	// webStoreDownload URL encoding.
	const dl = mod.webStoreDownload(id, '135.0.0.1');
	assert.ok(dl.includes('prodversion=135.0.0.1'));
	assert.ok(dl.includes(`x=id%3D${id}%26uc`));

	const enc = (s) => new TextEncoder().encode(s).buffer;

	// readUnpacked unwraps nested folder and derives stable ID.
	const manifestText = JSON.stringify({
		manifest_version: 3,
		name: 'Demo',
		version: '1.0',
	});
	const u1 = await mod.readUnpacked(
		{
			'wrap/manifest.json': enc(manifestText),
			'wrap/a.js': enc('1'),
			ignored: 'nope',
		},
		'demo.zip',
	);
	const u2 = await mod.readUnpacked(
		{ 'manifest.json': enc(manifestText) },
		'demo.zip',
	);
	assert.equal(u1.id, u2.id);
	assert.equal('a.js' in u1.index, true);
	assert.equal('ignored' in u1.index, false);

	// readUnpacked error paths.
	await assert.rejects(
		() => mod.readUnpacked({ 'a.js': enc('1') }, 'x'),
		/no manifest\.json/,
	);
	await assert.rejects(
		() =>
			mod.readUnpacked(
				{
					'manifest.json': enc(
						'{"name":"X","version":"1","manifest_version":3,"key":"!!!"}',
					),
				},
				'x',
			),
		/not base64/,
	);

	// readPackage reads stored ZIP and skips __MACOSX and directories.
	const zip = makeStoredZip([
		['dir/', ''],
		['__MACOSX/._manifest.json', 'junk'],
		['manifest.json', manifestText],
		['bg.js', 'console.log(1);'],
	]);
	const pkg = await mod.readPackage(zip, 'demo.zip');
	assert.equal(pkg.id, u1.id);
	assert.equal('bg.js' in pkg.index, true);
	assert.equal('__MACOSX/._manifest.json' in pkg.index, false);

	await assert.rejects(
		() => mod.readPackage(new Uint8Array([1, 2, 3, 4]), 'bad.zip'),
		/not a package|neither a \.crx/,
	);
});

test('extensions/pipeline covers request, before, send/DNR merge, received, and logged', async () => {
	const dispatched = [];
	const mockWr = {
		any: false,
		completes: false,
		load: async () => {},
		dispatch: async (_ch, event, details) => {
			dispatched.push({ event, details });
			return globalThis.__pipeTest.reply(event, details);
		},
	};
	globalThis.__pipeTest = {
		mockWr,
		reply: () => null,
	};
	try {
		const [{ ExtensionPipeline }, { extensionURL }] = await Promise.all([
			loadModule('src/server/extensions/pipeline.ts', {
				'./webRequest': `
					export const webRequests = globalThis.__pipeTest.mockWr;
					export const webRequestType = (dest, nav, top) =>
						dest === '' ? (nav ? (top ? 'main_frame' : 'sub_frame') : 'xmlhttprequest') : dest;
				`,
			}),
			loadModule('src/extensions/origin.ts'),
		]);

		const extId = 'a'.repeat(32);
		const registry = {
			get: (id) => (id === extId ? { record: { enabled: true } } : undefined),
			siteGranted: () => true,
		};
		const pipe = new ExtensionPipeline(registry, '/d/');
		assert.equal(pipe.active, false);
		assert.equal(pipe.logs, false);

		// Inactive returns null.
		assert.equal(
			pipe.request({
				url: 'https://example.com/',
				method: 'GET',
				destination: '',
				navigation: false,
				top: false,
				initiator: null,
				site: 'same-origin',
			}),
			null,
		);

		// Activate and check extension URL skip + initiator normalization.
		mockWr.any = true;
		mockWr.completes = true;
		assert.equal(
			pipe.request({
				url: extensionURL(extId, 'a.js'),
				method: 'GET',
				destination: 'script',
				navigation: false,
				top: false,
				initiator: null,
				site: 'same-origin',
			}),
			null,
		);
		const req = pipe.request({
			url: 'https://example.com/api',
			method: 'GET',
			destination: '',
			navigation: false,
			top: false,
			initiator: new URL(extensionURL(extId, 'p.html')).origin,
			site: 'cross-site',
			client: 'c1',
		});
		assert.ok(req);
		assert.equal(req.initiator, `chrome-extension://${extId}`);

		// before(): cancel, redirect, same-URL redirect ignored.
		globalThis.__pipeTest.reply = () => ({ cancel: true });
		assert.deepEqual(await pipe.before(req), {
			cancel: true,
			by: 'webRequest',
		});
		globalThis.__pipeTest.reply = () => ({
			redirectUrl: 'https://other.example/',
		});
		assert.deepEqual(await pipe.before(req), {
			redirect: 'https://other.example/',
			by: 'webRequest',
		});
		globalThis.__pipeTest.reply = () => ({ redirectUrl: req.url });
		assert.equal(await pipe.before(req), null);

		// send(): hides internal headers, restores DNR original in onBeforeSendHeaders, merges non-conflicting change.
		const dnr = new Map([['x-dnr', 'orig']]);
		globalThis.__pipeTest.reply = (ev, details) => {
			if (ev === 'onBeforeSendHeaders') {
				assert.deepEqual(details.requestHeaders, [
					{ name: 'x-dnr', value: 'orig' },
					{ name: 'x-keep', value: '1' },
				]);
				return {
					requestHeaders: [
						{ name: 'x-dnr', value: 'orig' },
						{ name: 'x-keep', value: '2' },
					],
				};
			}
			return null;
		};
		const sentHeaders = await pipe.send(
			req,
			[
				['x-dnr', 'dnr-val'],
				['x-keep', '1'],
				['x-internal', 'secret'],
			],
			(name) => name === 'x-internal',
			dnr,
		);
		assert.deepEqual(sentHeaders, [
			['x-dnr', 'dnr-val'],
			['x-keep', '2'],
			['x-internal', 'secret'],
		]);

		// send(): conflicting DNR edit drops whole listener change.
		globalThis.__pipeTest.reply = (ev) =>
			ev === 'onBeforeSendHeaders'
				? {
						requestHeaders: [
							{ name: 'x-dnr', value: 'conflict' },
							{ name: 'x-keep', value: '99' },
						],
					}
				: null;
		const dropped = await pipe.send(
			req,
			[
				['x-dnr', 'dnr-val'],
				['x-keep', '1'],
			],
			() => false,
			dnr,
		);
		assert.deepEqual(dropped, [
			['x-dnr', 'dnr-val'],
			['x-keep', '1'],
		]);

		// received(): cancel, redirect, headers.
		globalThis.__pipeTest.reply = () => ({ cancel: true });
		assert.deepEqual(await pipe.received(req, 200, 'OK', []), { cancel: true });
		globalThis.__pipeTest.reply = () => ({ redirectUrl: 'https://r.example/' });
		assert.deepEqual(await pipe.received(req, 200, 'OK', []), {
			redirect: 'https://r.example/',
		});
		globalThis.__pipeTest.reply = () => ({
			responseHeaders: [{ name: 'x-r', value: 'ok' }],
		});
		assert.deepEqual(await pipe.received(req, 200, 'OK', []), {
			headers: [['x-r', 'ok']],
		});

		// logged(): error vs blocked vs completed.
		dispatched.length = 0;
		globalThis.__pipeTest.reply = () => null;
		pipe.logged({
			url: 'https://example.com/api',
			method: 'GET',
			destination: '',
			status: 0,
			error: 'blocked',
			kind: 'blocked',
			cached: false,
			client: 'c1',
		});
		pipe.logged({
			url: 'https://example.com/api',
			method: 'GET',
			destination: '',
			status: 0,
			error: 'net',
			kind: 'fetch',
			cached: false,
			client: 'c1',
		});
		pipe.logged({
			url: 'https://example.com/api',
			method: 'GET',
			destination: '',
			status: 200,
			cached: true,
			client: 'c1',
		});
		assert.equal(dispatched[0].event, 'onErrorOccurred');
		assert.equal(dispatched[0].details.error, 'net::ERR_BLOCKED_BY_CLIENT');
		assert.equal(dispatched[1].details.error, 'net::ERR_FAILED');
		assert.equal(dispatched[2].event, 'onCompleted');
		assert.equal(dispatched[2].details.fromCache, true);
	} finally {
		delete globalThis.__pipeTest;
	}
});
