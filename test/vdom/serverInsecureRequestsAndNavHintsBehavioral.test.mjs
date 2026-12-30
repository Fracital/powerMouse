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

test('server insecureRequests: rememberUpgradeInsecure, upgradesInsecure, and postNotices', async () => {
	const prevClients = globalThis.clients;
	const posted = [];
	globalThis.clients = {
		get: async (id) =>
			id === 'c-live'
				? {
						id,
						url: 'https://proxy.test/s/page',
						postMessage: (msg) => posted.push({ id, msg }),
					}
				: undefined,
		matchAll: async () => [
			{
				id: 'parent-1',
				url: 'https://proxy.test/s/parent#frag',
				postMessage: (msg) => posted.push({ id: 'parent-1', msg }),
			},
		],
	};
	const { mod, cleanup } = await loadModule(
		'src/server/insecureRequests.ts',
		'insecureRequests',
	);
	try {
		assert.equal(mod.upgradesInsecure('c1', 'https://proxy.test/s/doc'), false);
		mod.rememberUpgradeInsecure('https://proxy.test/s/doc#hash');
		assert.equal(mod.upgradesInsecure('c1', 'https://proxy.test/s/doc'), true);
		// promoted to clientId set
		assert.equal(mod.upgradesInsecure('c1'), true);
		assert.equal(mod.upgradesInsecure('c-other'), false);

		await mod.postNotices(
			[{ kind: 'upgrade', url: 'http://a.example/x' }],
			'c-live',
			null,
		);
		assert.equal(posted.length, 1);
		assert.equal(posted[0].id, 'c-live');

		await mod.postNotices(
			[{ kind: 'block', url: 'http://b.example/y' }],
			undefined,
			'https://proxy.test/s/parent',
		);
		assert.equal(posted.length, 2);
		assert.equal(posted[1].id, 'parent-1');

		// empty notices are a no-op
		await mod.postNotices([], 'c-live', null);
		assert.equal(posted.length, 2);
	} finally {
		globalThis.clients = prevClients;
		cleanup();
	}
});

test('server navigationHints: record/peek/take/await, host navigation short-circuit, chains, and initiators', async () => {
	const { mod, cleanup } = await loadModule(
		'src/server/navigationHints.ts',
		'navigationHints',
	);
	try {
		const hint = {
			origin: 'https://site.example',
			activated: true,
			directory: '/stomp/d1/',
			nested: false,
			own: true,
			client: 'c1',
		};
		mod.recordNavigationHint('https://dest.example/page#h1', hint);
		assert.equal(
			mod.peekNavigationHint('https://dest.example/page#h2')?.origin,
			'https://site.example',
		);
		// peek does not consume
		assert.equal(
			mod.takeNavigationHint('https://dest.example/page')?.activated,
			true,
		);
		// take consumes once
		assert.equal(mod.takeNavigationHint('https://dest.example/page'), null);

		// awaitNavigationHint wakes when hint arrives
		const waiting = mod.awaitNavigationHint('https://dest.example/async', 500);
		mod.recordNavigationHint('https://dest.example/async', hint);
		assert.equal((await waiting)?.client, 'c1');

		// noteHostNavigation makes awaitNavigationHint return null immediately
		mod.noteHostNavigation('https://dest.example/host#f');
		assert.equal(
			await mod.awaitNavigationHint('https://dest.example/host', 500),
			null,
		);

		// awaitNavigationHintPeek returns hint without consuming
		const peeking = mod.awaitNavigationHintPeek(
			'https://dest.example/peek',
			500,
		);
		mod.recordNavigationHint('https://dest.example/peek', hint);
		assert.equal((await peeking)?.origin, 'https://site.example');
		assert.equal(
			mod.takeNavigationHint('https://dest.example/peek')?.origin,
			'https://site.example',
		);

		// recordNavigationChain merges policies by directive name
		mod.recordNavigationChain(
			'https://dest.example/chain#a',
			[['frame-src', 'https://a.example']],
			['https://parent.example'],
			'c1',
			true,
			"default-src 'self'",
		);
		mod.recordNavigationChain(
			'https://dest.example/chain',
			[
				['form-action', 'https://b.example'],
				['frame-src', 'https://updated.example'],
			],
			undefined,
			'c2',
			false,
		);
		const chain = mod.navigationChain('https://dest.example/chain');
		assert.ok(chain);
		assert.equal(chain.policies.length, 2);
		assert.deepEqual(chain.ancestors, ['https://parent.example']);
		assert.equal(chain.required, "default-src 'self'");
		assert.equal(
			chain.policies.find((p) => p.policy[0] === 'frame-src')?.policy[1],
			'https://updated.example',
		);

		// recordNavigationInitiator / takeNavigationInitiator single-use
		mod.recordNavigationInitiator('https://dest.example/pop#x', {
			referrer: 'https://proxy.test/s/origin',
			policy: 'strict-origin',
			origin: 'https://site.example',
			activated: true,
		});
		assert.equal(
			mod.takeNavigationInitiator('https://dest.example/pop')?.origin,
			'https://site.example',
		);
		assert.equal(mod.takeNavigationInitiator('https://dest.example/pop'), null);
	} finally {
		cleanup();
	}
});
