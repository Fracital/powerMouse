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
		export { ShieldsStore } from './src/server/shields.ts';
		export {
			requestIdentity,
			authorizationAhead,
			authenticate,
			refused,
			forgetAuthorizations,
		} from './src/server/httpAuth.ts';
	`;

	const result = await esbuild.build({
		stdin: {
			contents: entry,
			resolveDir: repoRoot,
			loader: 'ts',
			sourcefile: 'virtual-server-shields-httpauth.ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});

	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}#${++seq}`;
	return import(url);
}

test('ShieldsStore: neutral defaults, wildcard fallback, onion/allowHttp, seed validation, and fingerprint config', async () => {
	const { ShieldsStore } = await loadModules();
	const store = new ShieldsStore();

	// Neutral host defaults
	assert.equal(store.down('example.com'), false);
	assert.equal(store.blocks('example.com'), true);
	assert.equal(store.standard('example.com'), false);
	assert.equal(store.httpsUpgrade('example.com'), false);
	assert.equal(store.httpsOnly('example.com'), false);
	assert.equal(store.cookies('example.com'), 'allow');
	assert.equal(store.blockScripts('example.com'), false);
	assert.equal(store.fingerprintConfig('example.com'), undefined);
	assert.equal(store.fingerprint('example.com'), true);

	// Seed validation
	const initialSeed = store.seed;
	store.set([], -1);
	assert.equal(store.seed, initialSeed);
	store.set([], 1.5);
	assert.equal(store.seed, initialSeed);
	store.set([], 0x1_0000_0000);
	assert.equal(store.seed, initialSeed);
	store.set(
		[
			{
				host: '*',
				enabled: true,
				mode: 'standard',
				httpsUpgrade: 'strict',
				cookies: 'third-party',
			},
			{
				host: 'Example.COM',
				enabled: true,
				mode: 'allow',
				httpsUpgrade: 'upgrade',
				cookies: 'all',
				blockScripts: true,
				fingerprint: { canvas: true },
			},
			{
				host: 'Off.Example',
				enabled: false,
				mode: 'aggressive',
				httpsUpgrade: 'strict',
				cookies: 'all',
				blockScripts: true,
			},
		],
		42,
	);
	assert.equal(store.seed, 42);

	// Wildcard default governs unlisted hosts, but never upgrades .onion
	assert.equal(store.standard('news.example'), true);
	assert.equal(store.httpsUpgrade('news.example'), true);
	assert.equal(store.httpsOnly('news.example'), true);
	assert.equal(store.cookies('news.example'), 'third-party');
	assert.equal(store.httpsUpgrade('abc.ONION.'), false);
	assert.equal(store.httpsOnly('abc.onion..'), false);

	// allowHttp suppresses upgrade/httpsOnly across subsequent set() calls
	store.allowHttp('News.Example');
	assert.equal(store.httpsUpgrade('news.example'), false);
	assert.equal(store.httpsOnly('news.example'), false);
	store.set([
		{
			host: '*',
			enabled: true,
			mode: 'standard',
			httpsUpgrade: 'strict',
			cookies: 'third-party',
		},
		{
			host: 'Example.COM',
			enabled: true,
			mode: 'allow',
			httpsUpgrade: 'upgrade',
			cookies: 'all',
			blockScripts: true,
			fingerprint: { canvas: true },
		},
		{
			host: 'Off.Example',
			enabled: false,
			mode: 'aggressive',
			httpsUpgrade: 'strict',
			cookies: 'all',
			blockScripts: true,
		},
	]);
	assert.equal(store.httpsUpgrade('news.example'), false);

	// Host override (case-insensitive)
	assert.equal(store.blocks('example.com'), false);
	assert.equal(store.httpsUpgrade('example.com'), true);
	assert.equal(store.httpsOnly('example.com'), false);
	assert.equal(store.cookies('example.com'), 'all');
	assert.equal(store.blockScripts('example.com'), true);
	const fpCfg = store.fingerprintConfig('example.com');
	assert.ok(Array.isArray(fpCfg));
	assert.ok(fpCfg.includes('canvas'));
	assert.equal(store.fingerprintSurface('example.com', 'canvas'), true);

	// Master toggle down turns every layer off
	assert.equal(store.down('off.example'), true);
	assert.equal(store.blocks('off.example'), false);
	assert.equal(store.httpsUpgrade('off.example'), false);
	assert.equal(store.cookies('off.example'), 'allow');
	assert.equal(store.blockScripts('off.example'), false);
	assert.deepEqual(store.fingerprintConfig('off.example'), []);
	assert.equal(store.fingerprint('off.example'), false);
});

test('httpAuth: requestIdentity, Basic ahead cache, Digest preference and stale nonce, refused, and forgetAuthorizations', async () => {
	const {
		requestIdentity,
		authorizationAhead,
		authenticate,
		refused,
		forgetAuthorizations,
	} = await loadModules();

	forgetAuthorizations();

	// requestIdentity
	assert.equal(requestIdentity(null, new URL('https://a.example/x')), null);
	assert.deepEqual(
		requestIdentity(
			'user%201:p%3Ass https://a.example/x?q=1',
			new URL('https://a.example/x?q=1'),
		),
		{ user: 'user 1', password: 'p:ss' },
	);
	// http -> https upgrade keeps credentials
	assert.deepEqual(
		requestIdentity(
			'alice:secret http://a.example/x?q=1',
			new URL('https://a.example/x?q=1'),
		),
		{ user: 'alice', password: 'secret' },
	);
	// Mismatched host/path drops credentials
	assert.equal(
		requestIdentity(
			'alice:secret https://a.example/other',
			new URL('https://a.example/x'),
		),
		null,
	);
	assert.equal(
		requestIdentity(
			'alice:secret https://b.example/x',
			new URL('https://a.example/x'),
		),
		null,
	);

	// Basic 401 answered and remembered for directory
	const url1 = new URL('https://basic.example/priv/doc.html');
	const seenAuth = [];
	const res401 = {
		status: 401,
		headers: new Headers({ 'www-authenticate': 'Basic realm="Area"' }),
	};
	const ok = await authenticate(
		res401,
		url1,
		'GET',
		null,
		{ user: 'u', password: 'p' },
		async (auth) => {
			seenAuth.push(auth);
			return { status: 200, headers: new Headers() };
		},
	);
	assert.equal(ok.status, 200);
	assert.equal(seenAuth[0], `Basic ${btoa('u:p')}`);

	// authorizationAhead sends cached Basic for same directory prefix
	const ahead = authorizationAhead(
		new URL('https://basic.example/priv/sub/a'),
		'GET',
	);
	assert.ok(ahead);
	assert.equal(ahead.ahead, true);
	assert.equal(ahead.authorization, `Basic ${btoa('u:p')}`);
	assert.equal(
		authorizationAhead(new URL('https://basic.example/pub/a'), 'GET'),
		null,
	);

	// refused forgets the realm
	refused(res401, url1);
	assert.equal(authorizationAhead(url1, 'GET'), null);

	// Digest SHA-256 qop=auth preferred over Basic; stale=true re-answers with new nonce
	const dUrl = new URL('https://digest.example/api/data');
	const digestAuths = [];
	const firstDigest = {
		status: 401,
		headers: new Headers(),
		rawHeaders: [
			['WWW-Authenticate', 'Basic realm="API"'],
			[
				'WWW-Authenticate',
				'Digest realm="API", nonce="n1", algorithm=SHA-256, qop="auth", opaque="op1"',
			],
		],
	};
	let step = 0;
	const dRes = await authenticate(
		firstDigest,
		dUrl,
		'GET',
		null,
		{ user: 'bob', password: 'pw' },
		async (auth) => {
			digestAuths.push(auth);
			step++;
			if (step === 1) {
				return {
					status: 401,
					headers: new Headers({
						'www-authenticate':
							'Digest realm="API", nonce="n2", algorithm=SHA-256, qop="auth", stale=true',
					}),
				};
			}
			return { status: 200, headers: new Headers() };
		},
	);
	assert.equal(dRes.status, 200);
	assert.equal(digestAuths.length, 2);
	assert.ok(digestAuths[0].startsWith('Digest '));
	assert.ok(digestAuths[0].includes('nonce="n1"'));
	assert.ok(digestAuths[0].includes('algorithm=SHA-256'));
	assert.ok(digestAuths[1].includes('nonce="n2"'));

	const dAhead = authorizationAhead(dUrl, 'GET');
	assert.ok(dAhead);
	assert.equal(dAhead.scheme, 'digest');
	assert.ok(dAhead.authorization.includes('nonce="n2"'));
	assert.ok(dAhead.authorization.includes('nc=00000002'));

	// forgetAuthorizations by predicate and clear-all
	forgetAuthorizations((host) => host === 'digest.example');
	assert.equal(authorizationAhead(dUrl, 'GET'), null);
});
