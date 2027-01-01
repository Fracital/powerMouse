import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

async function loadModules() {
	const entry = `
		export {
			rememberVisitedHop,
			visitedArrived,
			takeVisitedHop,
		} from './src/server/visitedHops.ts';
		export {
			identityState,
			identityDone,
		} from './src/server/identityStates.ts';
		export { __store, __resetStore } from './__stub_permissions__';
	`;

	const permStub = `
		export const __store = new Map();
		export function __resetStore() {
			__store.clear();
		}
		export async function keptValue(key) {
			return __store.get(key);
		}
		export async function keepValue(key, value) {
			if (value === undefined) __store.delete(key);
			else __store.set(key, value);
		}
	`;

	const result = await esbuild.build({
		stdin: {
			contents: entry,
			resolveDir: repoRoot,
			loader: 'ts',
			sourcefile: 'virtual-server-visited-identity.ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-permissions',
				setup(build) {
					build.onResolve(
						{ filter: /^(\.\/permissions|\.\/__stub_permissions__)$/ },
						() => ({
							path: '__stub_permissions__',
							namespace: 'stub',
						}),
					);
					build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
						contents: permStub,
						loader: 'js',
					}));
				},
			},
		],
	});

	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	return import(url);
}

test('visitedHops: remember, hash stripping, overwrite, eviction at 256, TTL, visitedArrived, single-use take', async () => {
	const { rememberVisitedHop, visitedArrived, takeVisitedHop } =
		await loadModules();

	const realNow = performance.now.bind(performance);
	let fakeNow = 1000;
	performance.now = () => fakeNow;

	try {
		assert.equal(takeVisitedHop('https://example.com/missing'), null);

		rememberVisitedHop('https://example.com/page#frag1', {
			context: { frame: 'f1', top: 't1' },
			hops: 1,
		});
		// Overwrite same URL ignoring hash
		rememberVisitedHop('https://example.com/page#frag2', {
			context: { frame: 'f2', top: 't2' },
			directory: '/stomp/abc/',
			nested: false,
			hops: 2,
			crossed: true,
		});

		const taken = takeVisitedHop('https://example.com/page#other');
		assert.ok(taken);
		assert.deepEqual(taken.context, { frame: 'f2', top: 't2' });
		assert.equal(taken.directory, '/stomp/abc/');
		assert.equal(taken.nested, false);
		assert.equal(taken.hops, 2);
		assert.equal(taken.crossed, true);
		// Single-use consumption
		assert.equal(takeVisitedHop('https://example.com/page'), null);

		// visitedArrived ignores invalid payloads
		visitedArrived('https://example.com/bad', undefined);
		visitedArrived('https://example.com/bad', null);
		visitedArrived('https://example.com/bad', { hop: null });
		visitedArrived('https://example.com/bad', {
			hop: { context: { frame: 123, top: 't' }, hops: 0 },
		});
		visitedArrived('https://example.com/bad', {
			hop: { context: { frame: 'f', top: null }, hops: 0 },
		});
		visitedArrived('https://example.com/bad', {
			hop: { context: { frame: 'f', top: 't' }, hops: -1 },
		});
		visitedArrived('https://example.com/bad', {
			hop: { context: { frame: 'f', top: 't' }, hops: 1.5 },
		});
		visitedArrived('https://example.com/bad', {
			hop: { context: { frame: 'f', top: 't' }, hops: '1' },
		});
		assert.equal(takeVisitedHop('https://example.com/bad'), null);

		// visitedArrived accepts valid payload and filters optional fields
		visitedArrived('https://example.com/good#h', {
			hop: {
				context: { frame: 'af', top: 'at' },
				directory: '/stomp/slot2/',
				nested: 'iframe',
				hops: 3,
				crossed: true,
				extra: 'ignored',
			},
		});
		const arrived = takeVisitedHop('https://example.com/good');
		assert.ok(arrived);
		assert.deepEqual(arrived.context, { frame: 'af', top: 'at' });
		assert.equal(arrived.directory, '/stomp/slot2/');
		assert.equal(arrived.nested, 'iframe');
		assert.equal(arrived.hops, 3);
		assert.equal(arrived.crossed, true);
		assert.equal('extra' in arrived, false);

		visitedArrived('https://example.com/filtered', {
			hop: {
				context: { frame: 'af2', top: 'at2' },
				directory: 42,
				nested: true,
				hops: 0,
				crossed: false,
			},
		});
		const filtered = takeVisitedHop('https://example.com/filtered');
		assert.ok(filtered);
		assert.equal('directory' in filtered, false);
		assert.equal('nested' in filtered, false);
		assert.equal('crossed' in filtered, false);

		// Eviction at 256 entries (FIFO)
		for (let i = 0; i < 257; i++) {
			rememberVisitedHop(`https://example.com/item/${i}`, {
				context: { frame: `f${i}`, top: 't' },
				hops: i,
			});
		}
		assert.equal(takeVisitedHop('https://example.com/item/0'), null);
		const keptFirst = takeVisitedHop('https://example.com/item/1');
		assert.ok(keptFirst);
		assert.equal(keptFirst.hops, 1);
		const keptLast = takeVisitedHop('https://example.com/item/256');
		assert.ok(keptLast);
		assert.equal(keptLast.hops, 256);

		// TTL expiration (> 10000ms)
		rememberVisitedHop('https://example.com/ttl', {
			context: { frame: 'ft', top: 'tt' },
			hops: 0,
		});
		fakeNow += 10001;
		assert.equal(takeVisitedHop('https://example.com/ttl'), null);
	} finally {
		performance.now = realNow;
	}
});

test('identityStates: accounts ordering, quiet/mediation, cooldown escalation, max accounts, disconnected', async () => {
	const { identityState, identityDone, __store, __resetStore } =
		await loadModules();
	__resetStore();

	const realDateNow = Date.now;
	let fakeNow = 1_700_000_000_000;
	Date.now = () => fakeNow;

	const top = 'https://top.example';
	const rp = 'https://rp.example';
	const idp = 'https://idp.example';
	const accountsKey = `${top} fedcm-accounts ${rp} ${idp}`;
	const quietKey = `${top} fedcm-auto`;
	const mediationKey = `${rp} fedcm-mediation`;
	const cooldownKey = `${top} fedcm-closed`;

	try {
		// Initial empty state
		const empty = await identityState(top, rp, idp, true);
		assert.deepEqual(empty, {
			accounts: [],
			quiet: false,
			cooldown: false,
			testing: true,
		});

		// Ignore invalid/overlong account IDs
		await identityDone(top, rp, {
			op: 'identityDone',
			idp,
			how: 'chosen',
			account: null,
		});
		await identityDone(top, rp, {
			op: 'identityDone',
			idp,
			how: 'auto',
			account: 'x'.repeat(1025),
		});
		assert.equal(__store.has(accountsKey), false);

		// Auto sign-in records account and sets quiet window
		await identityDone(top, rp, {
			op: 'identityDone',
			idp,
			how: 'auto',
			account: 'alice',
		});
		fakeNow += 1000;
		await identityDone(top, rp, {
			op: 'identityDone',
			idp,
			how: 'auto',
			account: 'bob',
		});

		const afterAuto = await identityState(top, rp, idp, false);
		assert.deepEqual(afterAuto.accounts, ['bob', 'alice']);
		assert.equal(afterAuto.quiet, true);
		assert.equal(afterAuto.cooldown, false);
		assert.equal(afterAuto.testing, false);

		// Quiet expires after 10 minutes
		fakeNow += 10 * 60 * 1000;
		const afterQuietExpiry = await identityState(top, rp, idp, false);
		assert.equal(afterQuietExpiry.quiet, false);

		// Prevent sets mediation
		await identityDone(top, rp, { op: 'identityDone', idp, how: 'prevent' });
		assert.equal(__store.get(mediationKey), true);
		assert.equal((await identityState(top, rp, idp, false)).quiet, true);

		// Chosen clears both quiet and mediation and moves account to front
		__store.set(quietKey, fakeNow);
		fakeNow += 500;
		await identityDone(top, rp, {
			op: 'identityDone',
			idp,
			how: 'chosen',
			account: 'alice',
		});
		assert.equal(__store.has(quietKey), false);
		assert.equal(__store.has(mediationKey), false);
		const afterChosen = await identityState(top, rp, idp, false);
		assert.deepEqual(afterChosen.accounts, ['alice', 'bob']);
		assert.equal(afterChosen.quiet, false);

		// Non-finite account timestamps are ignored when reading
		__store.set(accountsKey, {
			alice: fakeNow,
			badNaN: Number.NaN,
			badInf: Infinity,
		});
		assert.deepEqual((await identityState(top, rp, idp, false)).accounts, [
			'alice',
		]);

		// Disconnected removes account and deletes record when empty
		await identityDone(top, rp, {
			op: 'identityDone',
			idp,
			how: 'disconnected',
			account: 'alice',
		});
		assert.equal(__store.has(accountsKey), false);

		// Closed escalates cooldown: 2h, 24h, 7d, 28d, then stays 28d
		const hour = 60 * 60 * 1000;
		const expected = [
			2 * hour,
			24 * hour,
			7 * 24 * hour,
			28 * 24 * hour,
			28 * 24 * hour,
		];
		for (let i = 0; i < expected.length; i++) {
			await identityDone(top, rp, { op: 'identityDone', idp, how: 'closed' });
			const entry = __store.get(cooldownKey);
			assert.equal(entry.count, i + 1);
			assert.equal(entry.until, fakeNow + expected[i]);
			assert.equal((await identityState(top, rp, idp, false)).cooldown, true);
		}

		// Invalid previous closed count resets to 1
		__store.set(cooldownKey, { count: -3, until: fakeNow - 1 });
		assert.equal((await identityState(top, rp, idp, false)).cooldown, false);
		await identityDone(top, rp, { op: 'identityDone', idp, how: 'closed' });
		assert.equal(__store.get(cooldownKey).count, 1);

		// MAX_ACCOUNTS = 64 evicts oldest accounts
		__store.delete(accountsKey);
		for (let i = 0; i < 66; i++) {
			fakeNow += 10;
			await identityDone(top, rp, {
				op: 'identityDone',
				idp,
				how: 'chosen',
				account: `u${i}`,
			});
		}
		const capped = await identityState(top, rp, idp, false);
		assert.equal(capped.accounts.length, 64);
		assert.equal(capped.accounts[0], 'u65');
		assert.equal(capped.accounts[63], 'u2');
		assert.equal(capped.accounts.includes('u0'), false);
		assert.equal(capped.accounts.includes('u1'), false);
	} finally {
		Date.now = realDateNow;
	}
});
