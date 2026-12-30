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

test('server inline: isInlineToken, putInline, takeInline scoping and race wakeup', async () => {
	const { mod, cleanup } = await loadModule('src/server/inline.ts', 'inline');
	try {
		const tokA = 'aB12_cD34-eF56gH78iJ90';
		const tokB = 'zY98_xW76-vU54tS32rQ10';
		assert.equal(mod.isInlineToken(tokA), true);
		assert.equal(mod.INLINE_TOKEN.test(tokA), true);
		assert.equal(mod.isInlineToken('short'), false);
		assert.equal(mod.isInlineToken('a'.repeat(21) + '!'), false);
		assert.equal(mod.INLINE_MAX, 4 * 1024 * 1024);

		// put before take: single-use and directory scoped
		mod.putInline(tokA, {
			directory: '/stomp/d1/',
			markup: '<h1>hi</h1>',
			url: 'https://site.example/inline',
		});
		const got = await mod.takeInline(tokA, '/stomp/d1/');
		assert.equal(got?.markup, '<h1>hi</h1>');
		// second take fails immediately (waiting would time out; instead test foreign dir below)

		// foreign directory receives null
		mod.putInline(tokA, {
			directory: '/stomp/d1/',
			markup: '<h1>secret</h1>',
			url: 'https://site.example/inline',
		});
		assert.equal(await mod.takeInline(tokA, '/stomp/other/'), null);

		// take before put: wakes waiter immediately when putInline arrives
		const waiting = mod.takeInline(tokB, '/stomp/d2/');
		mod.putInline(tokB, {
			directory: '/stomp/d2/',
			markup: '<p>async</p>',
			url: 'https://site.example/async',
		});
		assert.equal((await waiting)?.markup, '<p>async</p>');
	} finally {
		cleanup();
	}
});

test('server permissions: decide, settle, device grants, deviceSalt, and registerPermissionRoute', async () => {
	const prevClients = globalThis.clients;
	globalThis.clients = {
		get: async (id) => {
			if (id === 'w1')
				return { id, type: 'worker', url: 'https://proxy.test/w' };
			if (id === 'win1')
				return { id, type: 'window', url: 'https://proxy.test/d' };
			return undefined;
		},
	};
	const { mod, cleanup } = await loadModule(
		'src/server/permissions.ts',
		'permissions',
	);
	try {
		const siteA = 'https://a.example';
		const siteB = 'https://b.example';

		// denied by browser -> blocked
		assert.deepEqual(
			await mod.decide(siteA, 'geolocation', 'denied', async () => true),
			{ decision: 'blocked' },
		);

		// prompt -> browser token; concurrent second site gets dismissed
		const first = await mod.decide(
			siteA,
			'geolocation',
			'prompt',
			async () => true,
		);
		assert.equal(first.decision, 'browser');
		assert.ok(typeof first.token === 'string' && first.token.length === 32);
		assert.deepEqual(
			await mod.decide(siteB, 'geolocation', 'prompt', async () => true),
			{ decision: 'dismissed' },
		);

		// settle with wrong site is ignored; right site persists granted
		await mod.settle(siteB, 'geolocation', first.token, 'denied');
		await mod.settle(siteA, 'geolocation', first.token, 'granted');
		assert.deepEqual(
			await mod.decide(siteA, 'geolocation', 'prompt', async () => false),
			{ decision: 'granted' },
		);

		// real=granted asks host callback for a new site
		assert.deepEqual(
			await mod.decide(siteB, 'camera', 'granted', async () => false),
			{ decision: 'denied' },
		);
		assert.deepEqual(
			await mod.decide(siteB, 'camera', 'prompt', async () => true),
			{ decision: 'denied' },
		);

		const docStates = await mod.documentStates(siteA, {
			features: new Map([['camera', false]]),
			allFeatures: new Map([['publickey-credentials-get', false]]),
		});
		assert.equal(docStates.states.geolocation, 'granted');
		assert.equal(docStates.features.camera, false);
		assert.equal(docStates.features['publickey-credentials-get'], false);
		assert.equal(docStates.features['publickey-credentials-create'], true);

		// opaque origin gets a new device salt every call; named origin caches it
		const s1 = await mod.deviceSalt('null');
		const s2 = await mod.deviceSalt('null');
		assert.notEqual(s1, s2);
		const a1 = await mod.deviceSalt(siteA);
		const a2 = await mod.deviceSalt(siteA);
		assert.equal(a1, a2);

		// deviceOp grant, list, forget
		assert.equal(mod.deviceOp(siteA, { op: 'bogus', kind: 'usb' }), null);
		assert.equal(
			await mod.deviceOp(siteA, {
				op: 'grant',
				kind: 'bluetooth',
				key: 'dev-1',
				services: ['battery_service', 123],
			}),
			true,
		);
		assert.deepEqual(await mod.deviceGrants(siteA, 'bluetooth'), [
			{ key: 'dev-1', services: ['battery_service'] },
		]);
		assert.equal(await mod.forgetDevice(siteA, 'bluetooth', 'dev-1'), false);
		assert.deepEqual(await mod.deviceGrants(siteA, 'bluetooth'), []);

		// registerPermissionRoute access checks
		const routes = new Map();
		mod.registerPermissionRoute({ routes }, () => siteA);
		const handler = [...routes.values()][0];

		const notPost = await handler(
			new Request('https://proxy.test/perm', { method: 'GET' }),
			new URL('https://proxy.test/perm'),
			{ clientId: 'w1' },
		);
		assert.equal(notPost.status, 403);

		const notWorker = await handler(
			new Request('https://proxy.test/perm', {
				method: 'POST',
				body: JSON.stringify({ op: 'states', site: siteA }),
			}),
			new URL('https://proxy.test/perm'),
			{ clientId: 'win1' },
		);
		assert.equal(notWorker.status, 403);

		const wrongSite = await handler(
			new Request('https://proxy.test/perm', {
				method: 'POST',
				body: JSON.stringify({ op: 'states', site: siteB }),
			}),
			new URL('https://proxy.test/perm'),
			{ clientId: 'w1' },
		);
		assert.equal(wrongSite.status, 403);

		const ok = await handler(
			new Request('https://proxy.test/perm', {
				method: 'POST',
				body: JSON.stringify({ op: 'states', site: siteA }),
			}),
			new URL('https://proxy.test/perm'),
			{ clientId: 'w1' },
		);
		assert.equal(ok.status, 200);
		assert.equal((await ok.json()).states.geolocation, 'granted');
	} finally {
		globalThis.clients = prevClients;
		cleanup();
	}
});
