import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const store = new Map();
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					servedLoadClient,
					openLoadChannel,
					takeLoadGrant,
				} from './src/server/loadGrants.ts';
				export {
					identityDone,
					identityState,
				} from './src/server/identityStates.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-permissions',
				setup(build) {
					build.onResolve({ filter: /^\.\/permissions$/ }, () => ({
						path: 'permissions-stub',
						namespace: 'stub',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
						contents: `
							const mem = globalThis.__testPermStore;
							export async function keptValue(k) { return mem.get(k); }
							export async function keepValue(k, v) {
								if (v === undefined) mem.delete(k);
								else mem.set(k, v);
							}
						`,
						loader: 'js',
					}));
				},
			},
		],
	});
	globalThis.__testPermStore = store;
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	const mod = await import(url);
	return { mod, store };
}

test('loadGrants accepts served client, resolves waiter-first race, and blocks replay/cross-client', async () => {
	const { mod } = await loadModules();
	const { servedLoadClient, openLoadChannel, takeLoadGrant } = mod;

	const ch1 = new MessageChannel();
	const ch2 = new MessageChannel();
	const extra = new MessageChannel();

	// Minimal self.clients stub so cross-client ask() does not throw
	const origSelf = globalThis.self;
	globalThis.self = {
		clients: {
			async get() {
				return undefined;
			},
			async matchAll() {
				return [];
			},
		},
	};

	try {
		servedLoadClient('c1');
		const ack1 = new Promise((r) => {
			ch1.port2.once('message', r);
		});
		assert.equal(openLoadChannel('c1', ch1.port1), true);
		assert.equal(await ack1, true);
		assert.equal(openLoadChannel('c1', extra.port1), false);

		// Waiter-first announcement race with fragment stripped
		const tokenA = 'AAAAAAAAAAAAAAAAAAAAAA';
		const pending = takeLoadGrant(
			tokenA,
			'c1',
			'https://example.com/a.png#top',
		);
		ch1.port2.postMessage({
			token: tokenA,
			url: 'https://example.com/a.png',
			load: 'image',
		});
		assert.equal(await pending, 'image');

		// Replay returns null
		assert.equal(
			await takeLoadGrant(tokenA, 'c1', 'https://example.com/a.png'),
			null,
		);

		// Cross-client redemption returns null
		servedLoadClient('c2');
		assert.equal(openLoadChannel('c2', ch2.port1), true);
		const tokenB = 'BBBBBBBBBBBBBBBBBBBBBB';
		ch1.port2.postMessage({
			token: tokenB,
			url: 'https://example.com/b.png',
			load: 'image',
		});
		await new Promise((r) => setTimeout(r, 15));
		assert.equal(
			await takeLoadGrant(tokenB, 'c2', 'https://example.com/b.png'),
			null,
		);
	} finally {
		globalThis.self = origSelf;
		ch1.port1.close();
		ch1.port2.close();
		ch2.port1.close();
		ch2.port2.close();
		extra.port1.close();
		extra.port2.close();
	}
});

test('identityDone and identityState handle __proto__ account ID, quiet, and cooldown', async () => {
	const { mod, store } = await loadModules();
	const { identityDone, identityState } = mod;
	try {
		const top = 'https://rp.example';
		const rp = 'https://rp.example';
		const idp = 'https://idp.example';

		await identityDone(top, rp, {
			op: 'identityDone',
			idp,
			account: '__proto__',
			how: 'auto',
		});
		let state = await identityState(top, rp, idp, false);
		assert.deepEqual(state.accounts, ['__proto__']);
		assert.equal(state.quiet, true);
		assert.equal(state.cooldown, false);
		assert.equal({}.polluted, undefined);

		await identityDone(top, rp, {
			op: 'identityDone',
			idp,
			account: '__proto__',
			how: 'chosen',
		});
		state = await identityState(top, rp, idp, true);
		assert.deepEqual(state.accounts, ['__proto__']);
		assert.equal(state.quiet, false);
		assert.equal(state.testing, true);

		await identityDone(top, rp, {
			op: 'identityDone',
			idp,
			how: 'closed',
		});
		state = await identityState(top, rp, idp, false);
		assert.equal(state.cooldown, true);
	} finally {
		store.clear();
		delete globalThis.__testPermStore;
	}
});
