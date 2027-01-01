import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

async function loadSwParts(partsComment) {
	const result = await esbuild.build({
		stdin: {
			contents: `export { swPart } from './src/server/swParts.ts';`,
			resolveDir: root,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		banner: {
			js: `function __stompSwParts() { /*${partsComment}*/ }`,
		},
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

async function loadPasskeys() {
	const result = await esbuild.build({
		stdin: {
			contents: `export * from './src/server/passkeys.ts';`,
			resolveDir: root,
			loader: 'ts',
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
						path: 'stub:suffix',
						namespace: 'stub',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
						contents: `
							export function getPublicSuffix(host) {
								const i = host.lastIndexOf('.');
								return i === -1 ? null : host.slice(i + 1);
							}
							export function getDomain(host) {
								const parts = host.split('.');
								if (parts.length < 2) return null;
								return parts.slice(-2).join('.');
							}
						`,
						loader: 'js',
					}));
				},
			},
		],
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

function makeBuf(len = 16) {
	return new Uint8Array(len).buffer;
}

test('swPart: extracts multiple parts, restores escaped comment close, throws on missing', async () => {
	const comment =
		'\u0002alpha\u0003hello *\u0001/ world\u0002beta\u0003{"a":1}';
	const { swPart } = await loadSwParts(comment);
	assert.equal(swPart('alpha'), 'hello */ world');
	assert.equal(swPart('beta'), '{"a":1}');
	assert.throws(
		() => swPart('missing'),
		/STomp: the service worker carries no part 'missing'/,
	);
});

test('passkeyCeremony: policy checks, sanitization, cross-origin topOrigin, appid, and well-known', async () => {
	const { passkeyCeremony } = await loadPasskeys();
	const dummyTransport = {
		request: async () => ({
			status: 404,
			headers: [],
			body: null,
		}),
	};

	// invalid or non-https real URL is refused
	const badUrl = await passkeyCeremony(
		{ op: 'get', options: {}, sameOriginWithAncestors: true },
		'not-a-url',
		'https://app.example',
		null,
		'c1',
		dummyTransport,
	);
	assert.equal(badUrl.error[0], 'NotAllowedError');

	const httpUrl = await passkeyCeremony(
		{ op: 'get', options: {}, sameOriginWithAncestors: true },
		'http://app.example/page',
		'http://app.example',
		null,
		'c1',
		dummyTransport,
	);
	assert.equal(httpUrl.error[0], 'NotAllowedError');

	// policy refusal when doc disables feature
	const deniedDoc = {
		allFeatures: new Map([['publickey-credentials-create', false]]),
	};
	const policyDenied = await passkeyCeremony(
		{ op: 'create', options: {}, sameOriginWithAncestors: true },
		'https://app.example/page',
		'https://app.example',
		deniedDoc,
		'c1',
		dummyTransport,
	);
	assert.equal(policyDenied.error[0], 'NotAllowedError');
	assert.match(policyDenied.error[1], /publickey-credentials-create/);

	// unknown doc in cross-origin frame is denied by default allowlist
	const crossDocDenied = await passkeyCeremony(
		{ op: 'get', options: {}, sameOriginWithAncestors: false },
		'https://app.example/page',
		'https://outer.example',
		null,
		'c1',
		dummyTransport,
	);
	assert.equal(crossDocDenied.error[0], 'NotAllowedError');
	assert.match(crossDocDenied.error[1], /publickey-credentials-get/);

	// valid create ceremony builds sanitized object and sets topOrigin when cross-origin
	const allowedDoc = { allFeatures: new Map() };
	const created = await passkeyCeremony(
		{
			op: 'create',
			sameOriginWithAncestors: false,
			options: {
				rpName: 'Example',
				rpId: 'app.example',
				user: { id: makeBuf(8), name: 'u', displayName: 'User' },
				challenge: makeBuf(16),
				algs: [-7, -257],
				exclude: [makeBuf(4)],
				residentKey: 'required',
				userVerification: 'bogus',
				largeBlob: 'required',
				prf: { eval: { first: makeBuf(4), second: makeBuf(4) } },
				conditional: true,
				extraIgnored: 123,
			},
		},
		'https://app.example/login',
		'https://app.example',
		allowedDoc,
		'client-1',
		dummyTransport,
	);
	assert.equal(created.type, 'create');
	assert.equal(created.origin, 'https://app.example');
	assert.equal(created.topOrigin, 'https://app.example');
	assert.equal(created.rpId, 'app.example');
	assert.equal(created.client, 'client-1');
	assert.equal(created.options.residentKey, 'required');
	assert.equal(created.options.userVerification, 'preferred');
	assert.equal(created.options.largeBlob, 'required');
	assert.equal(created.options.conditional, true);
	assert.equal('extraIgnored' in created.options, false);

	// user id > 64 bytes rejected
	const badUserId = await passkeyCeremony(
		{
			op: 'create',
			sameOriginWithAncestors: true,
			options: {
				rpName: 'Example',
				user: { id: makeBuf(65), name: 'u', displayName: 'User' },
				challenge: makeBuf(16),
				algs: [-7],
				exclude: [],
			},
		},
		'https://app.example/login',
		'https://app.example',
		allowedDoc,
		'client-1',
		dummyTransport,
	);
	assert.equal(badUserId.error[0], 'NotAllowedError');

	// invalid appid returns SecurityError
	const badAppId = await passkeyCeremony(
		{
			op: 'get',
			sameOriginWithAncestors: true,
			options: {
				challenge: makeBuf(16),
				allow: [],
				appid: 'https://evil.example/id.json',
			},
		},
		'https://app.example/login',
		'https://app.example',
		allowedDoc,
		'client-1',
		dummyTransport,
	);
	assert.equal(badAppId.error[0], 'SecurityError');

	// valid same-site appid and largeBlob write
	const goodGet = await passkeyCeremony(
		{
			op: 'get',
			sameOriginWithAncestors: true,
			options: {
				challenge: makeBuf(16),
				allow: [makeBuf(8)],
				appid: 'https://id.app.example/appid.json',
				largeBlob: { write: makeBuf(12) },
				getCredBlob: true,
				prf: { byCredential: { cred1: { first: makeBuf(4) } } },
			},
		},
		'https://app.example/login',
		'https://app.example',
		allowedDoc,
		'client-1',
		dummyTransport,
	);
	assert.equal(goodGet.type, 'get');
	assert.equal('topOrigin' in goodGet, false);
	assert.equal(goodGet.options.getCredBlob, true);
	assert.equal(goodGet.options.largeBlob.write.byteLength, 12);
	assert.equal(Object.getPrototypeOf(goodGet.options.prf.byCredential), null);

	// valid signal ceremony
	const sig = await passkeyCeremony(
		{
			op: 'signal',
			signal: { kind: 'unknown', rpId: 'app.example', credentialId: 'cid' },
		},
		'https://app.example/login',
		'https://app.example',
		allowedDoc,
		'client-1',
		dummyTransport,
	);
	assert.equal(sig.type, 'signal');
	assert.equal(sig.signal.kind, 'unknown');
	assert.equal(sig.signal.credentialId, 'cid');

	// related-origin lookup via /.well-known/webauthn
	const seen = [];
	const rorTransport = {
		request: async (url) => {
			seen.push(url.toString());
			if (url.toString() === 'https://rp.example/.well-known/webauthn') {
				return {
					status: 302,
					headers: [['Location', 'https://rp.example/webauthn.json']],
					body: null,
				};
			}
			return {
				status: 200,
				headers: [['Content-Type', 'application/json; charset=utf-8']],
				body: JSON.stringify({ origins: ['https://app.example'] }),
			};
		},
	};
	const rorGet = await passkeyCeremony(
		{
			op: 'get',
			sameOriginWithAncestors: true,
			options: {
				rpId: 'rp.example',
				challenge: makeBuf(16),
				allow: [],
			},
		},
		'https://app.example/login',
		'https://app.example',
		allowedDoc,
		'client-1',
		rorTransport,
		'TestUA/1.0',
	);
	assert.equal(rorGet.type, 'get');
	assert.equal(rorGet.rpId, 'rp.example');
	assert.deepEqual(seen, [
		'https://rp.example/.well-known/webauthn',
		'https://rp.example/webauthn.json',
	]);
});
