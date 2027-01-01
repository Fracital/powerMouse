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
			contextDeparture,
			contextArrived,
		} from './src/server/siteContext.ts';
		export {
			CACHE_SECRET_KEY,
			newCacheSecret,
			useCacheSecret,
			cacheMarkOf,
			keepCacheSecretWith,
			renewCacheSecret,
		} from './src/server/cacheMarks.ts';
		export {
			__calls,
			__resetStubs,
			__setHints,
			__setUpgrade,
		} from './__stub_siteContextDeps__';
	`;

	const depsStub = `
		export const __calls = {
			departingHints: [],
			arrivingHints: [],
			upgradesInsecure: [],
			rememberUpgradeInsecure: [],
		};
		let nextHints = {};
		let nextUpgrade = false;
		export function __resetStubs() {
			__calls.departingHints.length = 0;
			__calls.arrivingHints.length = 0;
			__calls.upgradesInsecure.length = 0;
			__calls.rememberUpgradeInsecure.length = 0;
			nextHints = {};
			nextUpgrade = false;
		}
		export function __setHints(hints) {
			nextHints = hints;
		}
		export function __setUpgrade(value) {
			nextUpgrade = value;
		}
		export async function departingHints(referrer, top, directory) {
			__calls.departingHints.push({ referrer, top, directory });
			return nextHints;
		}
		export function arrivingHints(hints, referrer, directory, topLevel) {
			__calls.arrivingHints.push({ hints, referrer, directory, topLevel });
		}
		export function upgradesInsecure(client, referrer) {
			__calls.upgradesInsecure.push({ client, referrer });
			return nextUpgrade;
		}
		export function rememberUpgradeInsecure(referrer) {
			__calls.rememberUpgradeInsecure.push(referrer);
		}
	`;

	const result = await esbuild.build({
		stdin: {
			contents: entry,
			resolveDir: repoRoot,
			loader: 'ts',
			sourcefile: 'virtual-server-sitecontext-cachemarks.ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-site-context-deps',
				setup(build) {
					build.onResolve(
						{
							filter:
								/^(\.\/clientHints|\.\/insecureRequests|\.\/__stub_siteContextDeps__)$/,
						},
						() => ({
							path: '__stub_siteContextDeps__',
							namespace: 'stub',
						}),
					);
					build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
						contents: depsStub,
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

test('siteContext: contextDeparture and contextArrived handle hints, upgradeInsecure, and invalid inputs', async () => {
	const {
		contextDeparture,
		contextArrived,
		__calls,
		__resetStubs,
		__setHints,
		__setUpgrade,
	} = await loadModules();
	__resetStubs();

	// Neither hints nor upgradeInsecure -> undefined
	assert.equal(
		await contextDeparture('https://host/d/p', 'https://top.example', '/d/'),
		undefined,
	);
	assert.equal(__calls.departingHints.length, 1);
	assert.equal(__calls.upgradesInsecure.length, 1);

	// Null referrer skips upgradesInsecure even if stub returns true
	__resetStubs();
	__setUpgrade(true);
	assert.equal(
		await contextDeparture(null, 'https://top.example', '/d/'),
		undefined,
	);
	assert.equal(__calls.upgradesInsecure.length, 0);

	// Only upgradeInsecure
	__resetStubs();
	__setUpgrade(true);
	assert.deepEqual(await contextDeparture('https://host/d/p', null, '/d/'), {
		upgradeInsecure: true,
	});

	// Only hints
	__resetStubs();
	const sampleHints = { accept: ['Sec-CH-UA'] };
	__setHints(sampleHints);
	assert.deepEqual(
		await contextDeparture('https://host/d/p', 'https://top.example', '/d/'),
		{
			hints: sampleHints,
		},
	);

	// Both hints and upgradeInsecure
	__resetStubs();
	__setHints(sampleHints);
	__setUpgrade(true);
	assert.deepEqual(
		await contextDeparture('https://host/d/p', 'https://top.example', '/d/'),
		{
			hints: sampleHints,
			upgradeInsecure: true,
		},
	);

	// contextArrived ignores invalid context objects
	__resetStubs();
	contextArrived(undefined, 'https://host/d/p', '/d/', false);
	contextArrived(null, 'https://host/d/p', '/d/', false);
	contextArrived('bad', 'https://host/d/p', '/d/', false);
	assert.equal(__calls.arrivingHints.length, 0);
	assert.equal(__calls.rememberUpgradeInsecure.length, 0);

	// contextArrived ignores non-object hints, non-true upgradeInsecure, and null referrer
	contextArrived(
		{ hints: 'nope', upgradeInsecure: 'true' },
		'https://host/d/p',
		'/d/',
		true,
	);
	contextArrived(
		{ hints: sampleHints, upgradeInsecure: true },
		null,
		'/d/',
		true,
	);
	assert.equal(__calls.arrivingHints.length, 1);
	assert.deepEqual(__calls.arrivingHints[0], {
		hints: sampleHints,
		referrer: null,
		directory: '/d/',
		topLevel: true,
	});
	assert.equal(__calls.rememberUpgradeInsecure.length, 0);

	// Valid contextArrived forwards both
	__resetStubs();
	contextArrived(
		{ hints: sampleHints, upgradeInsecure: true },
		'https://host/d/p',
		'/d/',
		false,
	);
	assert.equal(__calls.arrivingHints.length, 1);
	assert.equal(__calls.rememberUpgradeInsecure.length, 1);
	assert.equal(__calls.rememberUpgradeInsecure[0], 'https://host/d/p');
});

test('cacheMarks: secret validation, URL-safe 16-char marks, controller isolation, rotation, and keeper errors', async () => {
	const {
		CACHE_SECRET_KEY,
		newCacheSecret,
		useCacheSecret,
		cacheMarkOf,
		keepCacheSecretWith,
		renewCacheSecret,
	} = await loadModules();

	assert.equal(CACHE_SECRET_KEY, 'cacheMarkSecret');
	// Before any secret is loaded, cacheMarkOf returns ''
	assert.equal(cacheMarkOf('https://example.com'), '');
	assert.equal(cacheMarkOf(null), '');

	const s1 = newCacheSecret();
	assert.match(s1, /^[0-9a-f]{64}$/);

	// Invalid secrets are ignored
	useCacheSecret(null);
	useCacheSecret('short');
	useCacheSecret(s1.toUpperCase());
	useCacheSecret('z'.repeat(64));
	assert.equal(cacheMarkOf('https://example.com'), '');

	useCacheSecret(s1);
	assert.equal(cacheMarkOf(null), '');
	const m1 = cacheMarkOf('https://example.com');
	const m1Repeat = cacheMarkOf('https://example.com');
	const m1Ctrl = cacheMarkOf('https://example.com', 'sw-1');
	const m2 = cacheMarkOf('https://other.example');

	assert.match(m1, /^[A-Za-z0-9_-]{16}$/);
	assert.equal(m1, m1Repeat);
	assert.notEqual(m1, m1Ctrl);
	assert.notEqual(m1, m2);

	// Same secret is a no-op
	useCacheSecret(s1);
	assert.equal(cacheMarkOf('https://example.com'), m1);

	// Different valid secret changes marks
	const s2 = newCacheSecret();
	assert.notEqual(s1, s2);
	useCacheSecret(s2);
	const m1After = cacheMarkOf('https://example.com');
	assert.match(m1After, /^[A-Za-z0-9_-]{16}$/);
	assert.notEqual(m1After, m1);

	// Exercise MAX_MARKS (4096) eviction without throwing
	for (let i = 0; i < 4098; i++) {
		const mark = cacheMarkOf(`https://s${i}.example`);
		assert.equal(mark.length, 16);
	}

	// renewCacheSecret rotates secret and notifies keeper
	let kept = null;
	keepCacheSecretWith(async (fresh) => {
		kept = fresh;
	});
	await renewCacheSecret();
	assert.match(kept, /^[0-9a-f]{64}$/);
	assert.notEqual(kept, s2);
	assert.notEqual(cacheMarkOf('https://example.com'), m1After);

	// Keeper rejection is swallowed as non-fatal
	const beforeErrMark = cacheMarkOf('https://example.com');
	keepCacheSecretWith(async () => {
		throw new Error('db write failed');
	});
	await assert.doesNotReject(() => renewCacheSecret());
	assert.notEqual(cacheMarkOf('https://example.com'), beforeErrMark);
});
