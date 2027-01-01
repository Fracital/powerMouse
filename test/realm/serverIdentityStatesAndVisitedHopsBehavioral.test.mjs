import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

async function loadIdentityStates() {
	const store = new Map();
	const result = await esbuild.build({
		stdin: {
			contents: `export * from './src/server/identityStates.ts';`,
			resolveDir: root,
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
						path: 'stub:permissions',
						namespace: 'stub',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
						contents: `
							const map = globalThis.__testPermStore;
							export async function keptValue(k) { return map.get(k); }
							export async function keepValue(k, v) {
								if (v === undefined) map.delete(k);
								else map.set(k, v);
							}
						`,
						loader: 'js',
					}));
				},
			},
		],
	});
	globalThis.__testPermStore = store;
	try {
		const code = result.outputFiles[0].text;
		const mod = await import(
			`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
		);
		return { mod, store };
	} finally {
		// keep __testPermStore bound for runtime calls inside the returned module
	}
}

async function loadVisitedHops() {
	const result = await esbuild.build({
		stdin: {
			contents: `export * from './src/server/visitedHops.ts';`,
			resolveDir: root,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('identityStates: accounts ordering, cap, embargo, prevent, and cooldowns', async () => {
	const origNow = Date.now;
	let now = 1_700_000_000_000;
	Date.now = () => now;
	try {
		const { mod, store } = await loadIdentityStates();
		const top = 'https://app.example';
		const rp = 'https://app.example';
		const idp = 'https://idp.example/fedcm.json';

		const initial = await mod.identityState(top, rp, idp, true);
		assert.deepEqual(initial, {
			accounts: [],
			quiet: false,
			cooldown: false,
			testing: true,
		});

		// auto sign-in records returning account and triggers 10-minute quiet embargo
		await mod.identityDone(top, rp, {
			op: 'identityDone',
			idp,
			account: 'acct-1',
			how: 'auto',
		});
		const afterAuto = await mod.identityState(top, rp, idp, false);
		assert.deepEqual(afterAuto.accounts, ['acct-1']);
		assert.equal(afterAuto.quiet, true);
		assert.equal(afterAuto.cooldown, false);
		assert.equal(afterAuto.testing, false);

		// embargo expires after 10 minutes
		now += 10 * 60 * 1000;
		const afterEmbargo = await mod.identityState(top, rp, idp, false);
		assert.equal(afterEmbargo.quiet, false);

		// preventSilentAccess sets quiet regardless of timestamp
		await mod.identityDone(top, rp, {
			op: 'identityDone',
			idp,
			how: 'prevent',
		});
		const afterPrevent = await mod.identityState(top, rp, idp, false);
		assert.equal(afterPrevent.quiet, true);

		// chosen clears both quiet and mediation, and sorts newest account first
		now += 1000;
		await mod.identityDone(top, rp, {
			op: 'identityDone',
			idp,
			account: 'acct-2',
			how: 'chosen',
		});
		const afterChosen = await mod.identityState(top, rp, idp, false);
		assert.deepEqual(afterChosen.accounts, ['acct-2', 'acct-1']);
		assert.equal(afterChosen.quiet, false);

		// overlong account id is ignored
		await mod.identityDone(top, rp, {
			op: 'identityDone',
			idp,
			account: 'x'.repeat(1025),
			how: 'chosen',
		});
		assert.deepEqual((await mod.identityState(top, rp, idp, false)).accounts, [
			'acct-2',
			'acct-1',
		]);

		// disconnected removes the account; removing the last deletes the store entry
		await mod.identityDone(top, rp, {
			op: 'identityDone',
			idp,
			account: 'acct-1',
			how: 'disconnected',
		});
		assert.deepEqual((await mod.identityState(top, rp, idp, false)).accounts, [
			'acct-2',
		]);
		await mod.identityDone(top, rp, {
			op: 'identityDone',
			idp,
			account: 'acct-2',
			how: 'disconnected',
		});
		assert.deepEqual(
			(await mod.identityState(top, rp, idp, false)).accounts,
			[],
		);
		assert.equal(store.has(`${top} fedcm-accounts ${rp} ${idp}`), false);

		// escalating cooldowns: 2h, 24h, 7d, 28d (capped)
		const hour = 60 * 60 * 1000;
		const expected = [
			2 * hour,
			24 * hour,
			7 * 24 * hour,
			28 * 24 * hour,
			28 * 24 * hour,
		];
		for (let i = 0; i < expected.length; i++) {
			await mod.identityDone(top, rp, {
				op: 'identityDone',
				idp,
				how: 'closed',
			});
			const entry = store.get(`${top} fedcm-closed`);
			assert.equal(entry.count, i + 1);
			assert.equal(entry.until, now + expected[i]);
			assert.equal(
				(await mod.identityState(top, rp, idp, false)).cooldown,
				true,
			);
			now += expected[i];
			assert.equal(
				(await mod.identityState(top, rp, idp, false)).cooldown,
				false,
			);
		}

		// cap returning accounts at 64, evicting oldest
		for (let i = 0; i < 66; i++) {
			now += 1;
			await mod.identityDone(top, rp, {
				op: 'identityDone',
				idp,
				account: `u${i}`,
				how: 'chosen',
			});
		}
		const capped = (await mod.identityState(top, rp, idp, false)).accounts;
		assert.equal(capped.length, 64);
		assert.equal(capped[0], 'u65');
		assert.equal(capped[63], 'u2');
	} finally {
		Date.now = origNow;
		delete globalThis.__testPermStore;
	}
});

test('visitedHops: remember, take, fragment stripping, validation, TTL, and eviction', async () => {
	const mod = await loadVisitedHops();

	assert.equal(mod.takeVisitedHop('https://a.example/missing'), null);

	// fragment is stripped on both remember and take; take is single-use
	mod.rememberVisitedHop('https://a.example/page#frag1', {
		context: { frame: 'f1', top: 't1' },
		directory: '/stomp/abc/',
		nested: false,
		hops: 2,
		crossed: true,
	});
	const taken = mod.takeVisitedHop('https://a.example/page#frag2');
	assert.equal(typeof taken.at, 'number');
	assert.deepEqual(taken.context, { frame: 'f1', top: 't1' });
	assert.equal(taken.directory, '/stomp/abc/');
	assert.equal(taken.nested, false);
	assert.equal(taken.hops, 2);
	assert.equal(taken.crossed, true);
	assert.equal(mod.takeVisitedHop('https://a.example/page'), null);

	// visitedArrived rejects malformed payloads
	const bad = [
		undefined,
		null,
		{},
		{ hop: null },
		{ hop: { context: { frame: 1, top: 't' }, hops: 0 } },
		{ hop: { context: { frame: 'f', top: 't' }, hops: -1 } },
		{ hop: { context: { frame: 'f', top: 't' }, hops: 1.5 } },
	];
	for (const payload of bad) {
		mod.visitedArrived('https://a.example/bad', payload);
		assert.equal(mod.takeVisitedHop('https://a.example/bad'), null);
	}

	// visitedArrived preserves valid fields and drops invalid optional ones
	mod.visitedArrived('https://a.example/arrived#h', {
		hop: {
			context: { frame: 'f2', top: 't2' },
			directory: 123,
			nested: 'sub',
			hops: 0,
			crossed: 'yes',
		},
	});
	const arrived = mod.takeVisitedHop('https://a.example/arrived');
	assert.equal(typeof arrived.at, 'number');
	assert.deepEqual(arrived.context, { frame: 'f2', top: 't2' });
	assert.equal(arrived.directory, undefined);
	assert.equal(arrived.nested, 'sub');
	assert.equal(arrived.hops, 0);
	assert.equal(arrived.crossed, undefined);

	// eviction past 256 entries drops oldest first
	for (let i = 0; i < 260; i++) {
		mod.rememberVisitedHop(`https://a.example/item-${i}`, {
			context: { frame: 'f', top: 't' },
			hops: i,
		});
	}
	assert.equal(mod.takeVisitedHop('https://a.example/item-0'), null);
	assert.equal(mod.takeVisitedHop('https://a.example/item-3'), null);
	assert.equal(mod.takeVisitedHop('https://a.example/item-4')?.hops, 4);
	assert.equal(mod.takeVisitedHop('https://a.example/item-259')?.hops, 259);
});
