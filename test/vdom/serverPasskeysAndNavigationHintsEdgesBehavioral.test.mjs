import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

let seq = 0;

async function loadModules() {
	const entry = `
		export {
			recordNavigationHint,
			peekNavigationHint,
			awaitNavigationHintPeek,
			noteHostNavigation,
			takeNavigationHint,
			awaitNavigationHint,
			recordNavigationChain,
			navigationChain,
			recordNavigationInitiator,
			takeNavigationInitiator,
		} from './src/server/navigationHints.ts';
		export { passkeyCeremony } from './src/server/passkeys.ts';
	`;

	const result = await esbuild.build({
		stdin: {
			contents: entry,
			resolveDir: repoRoot,
			loader: 'ts',
			sourcefile: 'virtual-server-passkeys-navhints.ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-suffix',
				setup(build) {
					build.onResolve({ filter: /^\.\.\/suffix$/ }, () => ({
						path: '__stub_suffix__',
						namespace: 'stub',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
						contents: `
							export function getPublicSuffix(host) {
								const parts = host.split('.');
								return parts[parts.length - 1];
							}
							export function getDomain(host) {
								const parts = host.split('.');
								return parts.length >= 2 ? parts.slice(-2).join('.') : null;
							}
						`,
						loader: 'js',
					}));
				},
			},
		],
	});

	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}#${++seq}`;
	return import(url);
}

test('navigationHints: peek/take/await, host navigation wakeup, chain merging, initiator, TTL, and 256-entry cap', async () => {
	const {
		recordNavigationHint,
		peekNavigationHint,
		awaitNavigationHintPeek,
		noteHostNavigation,
		takeNavigationHint,
		awaitNavigationHint,
		recordNavigationChain,
		navigationChain,
		recordNavigationInitiator,
		takeNavigationInitiator,
	} = await loadModules();

	const realNow = performance.now.bind(performance);
	let fakeNow = 1000;
	performance.now = () => fakeNow;

	try {
		assert.equal(peekNavigationHint('https://a.example/none'), null);
		assert.equal(takeNavigationHint('https://a.example/none'), null);

		const hint = {
			origin: 'https://ref.example',
			activated: true,
			directory: '/d/',
			nested: false,
			own: true,
		};
		recordNavigationHint('https://a.example/p#1', hint);
		assert.equal(
			peekNavigationHint('https://a.example/p#2')?.origin,
			'https://ref.example',
		);
		assert.equal(takeNavigationHint('https://a.example/p#3')?.activated, true);
		assert.equal(takeNavigationHint('https://a.example/p'), null);

		// awaitNavigationHintPeek wakes on arrival
		const peekWait = awaitNavigationHintPeek(
			'https://a.example/late-peek',
			5000,
		);
		recordNavigationHint('https://a.example/late-peek#h', hint);
		assert.equal((await peekWait)?.origin, 'https://ref.example');
		assert.ok(takeNavigationHint('https://a.example/late-peek'));

		// noteHostNavigation wakes awaitNavigationHint and returns null
		const hostWait = awaitNavigationHint('https://a.example/typed', 5000);
		noteHostNavigation('https://a.example/typed#h');
		assert.equal(await hostWait, null);

		// TTL expiration (5000ms)
		recordNavigationHint('https://a.example/exp', hint);
		fakeNow += 5001;
		assert.equal(peekNavigationHint('https://a.example/exp'), null);

		// KEPT = 256 FIFO eviction
		for (let i = 0; i < 257; i++) {
			recordNavigationHint(`https://a.example/k/${i}`, {
				...hint,
				origin: `https://o${i}.example`,
			});
		}
		assert.equal(peekNavigationHint('https://a.example/k/0'), null);
		assert.equal(
			peekNavigationHint('https://a.example/k/1')?.origin,
			'https://o1.example',
		);
		assert.equal(
			peekNavigationHint('https://a.example/k/256')?.origin,
			'https://o256.example',
		);

		// recordNavigationChain merges distinct directives and replaces same directive
		recordNavigationChain(
			'https://a.example/chain#1',
			[['frame-src', ['https://f1.example'], false]],
			['https://top.example'],
			'parent-1',
			true,
			"default-src 'self'",
		);
		recordNavigationChain(
			'https://a.example/chain#2',
			[
				['form-action', ['https://form.example'], false],
				['frame-src', ['https://f2.example'], false],
			],
			undefined,
			'child-1',
			false,
		);
		const chain = navigationChain('https://a.example/chain');
		assert.ok(chain);
		assert.equal(chain.policies.length, 2);
		assert.deepEqual(chain.policies.map((p) => p.policy[0]).sort(), [
			'form-action',
			'frame-src',
		]);
		const framePolicy = chain.policies.find((p) => p.policy[0] === 'frame-src');
		assert.equal(framePolicy.client, 'child-1');
		assert.equal(chain.required, "default-src 'self'");
		assert.deepEqual(chain.ancestors, ['https://top.example']);

		fakeNow += 60_001;
		assert.equal(navigationChain('https://a.example/chain'), null);

		// Initiator single-use + TTL
		recordNavigationInitiator('https://a.example/init#1', {
			referrer: 'https://host/ref',
			policy: 'strict-origin',
			origin: 'https://ref.example',
			activated: true,
		});
		assert.equal(
			takeNavigationInitiator('https://a.example/init#2')?.policy,
			'strict-origin',
		);
		assert.equal(takeNavigationInitiator('https://a.example/init'), null);
	} finally {
		performance.now = realNow;
	}
});

test('passkeys: passkeyCeremony validation, policy gates, create/get/signal, and appid domain check', async () => {
	const { passkeyCeremony } = await loadModules();
	const transport = {
		async request() {
			return { status: 404, headers: [], body: null };
		},
	};
	const buf = (n) => new Uint8Array(n).buffer;

	// Invalid URL or non-secure origin
	assert.ok(
		'error' in
			(await passkeyCeremony(
				{ op: 'get', options: {} },
				'not-a-url',
				'https://a.example',
				null,
				'c1',
				transport,
			)),
	);
	assert.ok(
		'error' in
			(await passkeyCeremony(
				{ op: 'get', options: {} },
				'http://evil.example/',
				'http://evil.example',
				null,
				'c1',
				transport,
			)),
	);

	// Unknown op
	assert.ok(
		'error' in
			(await passkeyCeremony(
				{ op: 'bogus' },
				'https://app.example/',
				'https://app.example',
				null,
				'c1',
				transport,
			)),
	);

	// Default allowlist denies cross-origin without doc policy
	const deniedNoDoc = await passkeyCeremony(
		{ op: 'create', options: {} },
		'https://app.example/',
		'https://other.example',
		null,
		'c1',
		transport,
	);
	assert.equal(deniedNoDoc.error[0], 'NotAllowedError');

	// Explicit false in doc.allFeatures refuses ceremony
	const deniedDoc = {
		allFeatures: new Map([['publickey-credentials-create', false]]),
	};
	const refused = await passkeyCeremony(
		{ op: 'create', options: {} },
		'https://app.example/',
		'https://app.example',
		deniedDoc,
		'c1',
		transport,
	);
	assert.equal(refused.error[0], 'NotAllowedError');
	assert.ok(refused.error[1].includes('publickey-credentials-create'));

	// Valid create ceremony (cross-origin sets topOrigin)
	const created = await passkeyCeremony(
		{
			op: 'create',
			sameOriginWithAncestors: false,
			options: {
				rpName: 'App',
				user: { id: buf(8), name: 'alice', displayName: 'Alice' },
				challenge: buf(16),
				algs: [-7, -257],
				exclude: [buf(4)],
				residentKey: 'required',
				userVerification: 'unknown-fallback',
				largeBlob: 'preferred',
				prf: { eval: { first: buf(8) } },
				extra: 'stripped',
			},
		},
		'https://sub.app.example/',
		'https://top.example',
		{ allFeatures: new Map([['publickey-credentials-create', true]]) },
		'c1',
		transport,
	);
	assert.equal(created.type, 'create');
	assert.equal(created.origin, 'https://sub.app.example');
	assert.equal(created.topOrigin, 'https://top.example');
	assert.equal(created.rpId, 'sub.app.example');
	assert.equal(created.options.residentKey, 'required');
	assert.equal(created.options.userVerification, 'preferred');
	assert.equal('extra' in created.options, false);

	// appid from another site returns SecurityError
	const badAppId = await passkeyCeremony(
		{
			op: 'get',
			options: {
				challenge: buf(16),
				allow: [],
				appid: 'https://other.example/app.json',
			},
		},
		'https://app.example/',
		'https://app.example',
		null,
		'c1',
		transport,
	);
	assert.equal(badAppId.error[0], 'SecurityError');

	// Valid get ceremony with own appid, largeBlob.read, and prf.byCredential
	const got = await passkeyCeremony(
		{
			op: 'get',
			sameOriginWithAncestors: true,
			options: {
				challenge: buf(16),
				allow: [buf(4)],
				appid: 'https://id.app.example/app.json',
				largeBlob: { read: true },
				getCredBlob: true,
				prf: { byCredential: { cred1: { first: buf(4), second: buf(4) } } },
			},
		},
		'https://app.example/',
		'https://app.example',
		null,
		'c1',
		transport,
	);
	assert.equal(got.type, 'get');
	assert.equal('topOrigin' in got, false);
	assert.deepEqual(got.options.largeBlob, { read: true });
	assert.equal(got.options.getCredBlob, true);

	// Signal ceremonies: unknown, accepted, details, invalid
	const sigUnknown = await passkeyCeremony(
		{
			op: 'signal',
			signal: { kind: 'unknown', rpId: 'app.example', credentialId: 'cid' },
		},
		'https://app.example/',
		'https://app.example',
		null,
		'c1',
		transport,
	);
	assert.equal(sigUnknown.type, 'signal');
	assert.equal(sigUnknown.signal.kind, 'unknown');

	const sigAccepted = await passkeyCeremony(
		{
			op: 'signal',
			signal: {
				kind: 'accepted',
				rpId: 'app.example',
				userId: 'u1',
				ids: ['a', 'b'],
			},
		},
		'https://app.example/',
		'https://app.example',
		null,
		'c1',
		transport,
	);
	assert.equal(sigAccepted.type, 'signal');
	assert.deepEqual(sigAccepted.signal.ids, ['a', 'b']);

	const sigDetails = await passkeyCeremony(
		{
			op: 'signal',
			signal: {
				kind: 'details',
				rpId: 'app.example',
				userId: 'u1',
				name: 'a',
				displayName: 'A',
			},
		},
		'https://app.example/',
		'https://app.example',
		null,
		'c1',
		transport,
	);
	assert.equal(sigDetails.type, 'signal');
	assert.equal(sigDetails.signal.displayName, 'A');

	assert.ok(
		'error' in
			(await passkeyCeremony(
				{
					op: 'signal',
					signal: { kind: 'details', rpId: 'app.example', userId: 'u1' },
				},
				'https://app.example/',
				'https://app.example',
				null,
				'c1',
				transport,
			)),
	);
});
