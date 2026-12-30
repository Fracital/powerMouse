import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadPasskeysModule() {
	const outDir = join(
		tmpdir(),
		`stomp-passkeys-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'passkeys.mjs');
	await esbuild.build({
		entryPoints: ['src/server/passkeys.ts'],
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

function makeDoc(allFeaturesEntries = []) {
	return {
		origin: 'https://app.example.com',
		top: 'https://app.example.com',
		topLevel: true,
		enabled: new Set(),
		policy: {
			self: 'https://app.example.com',
			disabled: new Set(),
			declared: new Map(),
		},
		delegated: new Map(),
		parentOrigin: 'https://app.example.com',
		features: new Map(),
		allFeatures: new Map(allFeaturesEntries),
	};
}

function makeTransport(responder) {
	return {
		request: async (url, method, body, headers, signal) =>
			responder(url, method, body, headers, signal),
	};
}

const okTransport = makeTransport(() => ({
	status: 200,
	headers: [['content-type', 'application/json']],
	body: JSON.stringify({ origins: [] }),
}));

test('passkeyCeremony: create, get, policy refusals, appid checks, and malformed options', async () => {
	const { mod, cleanup } = await loadPasskeysModule();
	try {
		const challenge = new Uint8Array([1, 2, 3, 4]).buffer;
		const userId = new Uint8Array([9, 8, 7]).buffer;

		// invalid URL and non-trustworthy origin
		const badUrl = await mod.passkeyCeremony(
			{ op: 'create', options: {} },
			'not-a-url',
			'https://app.example.com',
			null,
			'c1',
			okTransport,
		);
		assert.equal(badUrl.error?.[0], 'NotAllowedError');

		const insecure = await mod.passkeyCeremony(
			{ op: 'create', options: {} },
			'http://app.example.com/login',
			'http://app.example.com',
			null,
			'c1',
			okTransport,
		);
		assert.equal(insecure.error?.[0], 'NotAllowedError');

		// unknown op
		const unknownOp = await mod.passkeyCeremony(
			{ op: 'other' },
			'https://app.example.com/login',
			'https://app.example.com',
			makeDoc(),
			'c1',
			okTransport,
		);
		assert.equal(unknownOp.error?.[0], 'NotAllowedError');

		// policy refusal from doc.allFeatures
		const blockedCreate = await mod.passkeyCeremony(
			{
				op: 'create',
				sameOriginWithAncestors: true,
				options: {
					rpName: 'Example',
					user: { id: userId, name: 'alice', displayName: 'Alice' },
					challenge,
					algs: [-7],
					exclude: [],
				},
			},
			'https://app.example.com/login',
			'https://app.example.com',
			makeDoc([['publickey-credentials-create', false]]),
			'c1',
			okTransport,
		);
		assert.equal(blockedCreate.error?.[0], 'NotAllowedError');
		assert.match(
			blockedCreate.error?.[1] ?? '',
			/publickey-credentials-create/,
		);

		// valid create with prf, largeBlob, credBlob, conditional, and cross-origin top
		const credBlob = new Uint8Array([42]).buffer;
		const prfFirst = new Uint8Array([10, 11]).buffer;
		const created = await mod.passkeyCeremony(
			{
				op: 'create',
				sameOriginWithAncestors: false,
				options: {
					rpName: 'Example',
					rpId: 'example.com',
					appid: 'https://login.example.com/u2f',
					user: { id: userId, name: 'alice', displayName: 'Alice' },
					challenge,
					algs: [-7, -257],
					exclude: [new Uint8Array([5]).buffer],
					attachment: 'platform',
					residentKey: 'required',
					userVerification: 'discouraged',
					largeBlob: 'required',
					credBlob,
					conditional: true,
					prf: { eval: { first: prfFirst } },
				},
			},
			'https://app.example.com/login',
			'https://outer.example',
			makeDoc([['publickey-credentials-create', true]]),
			'client-1',
			okTransport,
		);
		assert.equal(created.type, 'create');
		assert.equal(created.origin, 'https://app.example.com');
		assert.equal(created.topOrigin, 'https://outer.example');
		assert.equal(created.rpId, 'example.com');
		assert.equal(created.client, 'client-1');
		assert.equal(created.options.largeBlob, 'required');
		assert.equal(created.options.conditional, true);
		assert.equal(created.options.residentKey, 'required');
		assert.equal(created.options.userVerification, 'discouraged');
		assert.equal(created.options.credBlob, credBlob);
		assert.deepEqual(created.options.prf, { eval: { first: prfFirst } });

		// cross-site appid rejected with SecurityError
		const badAppId = await mod.passkeyCeremony(
			{
				op: 'create',
				sameOriginWithAncestors: true,
				options: {
					rpName: 'Example',
					appid: 'https://evil.other/u2f',
					user: { id: userId, name: 'alice', displayName: 'Alice' },
					challenge,
					algs: [-7],
					exclude: [],
				},
			},
			'https://app.example.com/login',
			'https://app.example.com',
			makeDoc(),
			'c1',
			okTransport,
		);
		assert.equal(badAppId.error?.[0], 'SecurityError');

		// oversized user.id (>64) and non-integer alg rejected
		const badUser = await mod.passkeyCeremony(
			{
				op: 'create',
				sameOriginWithAncestors: true,
				options: {
					rpName: 'Example',
					user: { id: new Uint8Array(65).buffer, name: 'a', displayName: 'A' },
					challenge,
					algs: [-7],
					exclude: [],
				},
			},
			'https://app.example.com/login',
			'https://app.example.com',
			makeDoc(),
			'c1',
			okTransport,
		);
		assert.equal(badUser.error?.[0], 'NotAllowedError');

		const badAlg = await mod.passkeyCeremony(
			{
				op: 'create',
				sameOriginWithAncestors: true,
				options: {
					rpName: 'Example',
					user: { id: userId, name: 'a', displayName: 'A' },
					challenge,
					algs: [1.5],
					exclude: [],
				},
			},
			'https://app.example.com/login',
			'https://app.example.com',
			makeDoc(),
			'c1',
			okTransport,
		);
		assert.equal(badAlg.error?.[0], 'NotAllowedError');

		// valid get with prf.byCredential and largeBlob.write
		const got = await mod.passkeyCeremony(
			{
				op: 'get',
				sameOriginWithAncestors: true,
				options: {
					challenge,
					allow: [new Uint8Array([1, 2]).buffer],
					userVerification: 'invalid-falls-back',
					mediation: 'conditional',
					getCredBlob: true,
					largeBlob: { write: new Uint8Array([3, 4]).buffer },
					prf: {
						eval: { first: prfFirst, second: prfFirst },
						byCredential: { credA: { first: prfFirst } },
					},
				},
			},
			'https://app.example.com/login',
			'https://app.example.com',
			makeDoc([['publickey-credentials-get', true]]),
			'c2',
			okTransport,
		);
		assert.equal(got.type, 'get');
		assert.equal(got.topOrigin, undefined);
		assert.equal(got.options.userVerification, 'preferred');
		assert.equal(got.options.getCredBlob, true);
		assert.equal(got.options.mediation, 'conditional');
		assert.ok(got.options.largeBlob.write instanceof ArrayBuffer);
		assert.deepEqual(got.options.prf.byCredential.credA, { first: prfFirst });

		// get without doc in cross-origin frame is refused by default allowlist
		const noDocCross = await mod.passkeyCeremony(
			{
				op: 'get',
				options: { challenge, allow: [] },
			},
			'https://app.example.com/login',
			'https://other.example',
			null,
			'c2',
			okTransport,
		);
		assert.equal(noDocCross.error?.[0], 'NotAllowedError');
		assert.match(noDocCross.error?.[1] ?? '', /publickey-credentials-get/);
	} finally {
		cleanup();
	}
});

test('passkeyCeremony: signal validation and related-origin wellKnown handling', async () => {
	const { mod, cleanup } = await loadPasskeysModule();
	try {
		const unknownSignal = await mod.passkeyCeremony(
			{
				op: 'signal',
				signal: {
					kind: 'unknown',
					rpId: 'app.example.com',
					credentialId: 'cred-1',
				},
			},
			'https://app.example.com',
			'https://app.example.com',
			null,
			'c1',
			okTransport,
		);
		assert.equal(unknownSignal.type, 'signal');
		assert.equal(unknownSignal.signal.kind, 'unknown');

		const acceptedSignal = await mod.passkeyCeremony(
			{
				op: 'signal',
				signal: {
					kind: 'accepted',
					rpId: 'app.example.com',
					userId: 'u1',
					ids: ['a', 'b'],
				},
			},
			'https://app.example.com',
			'https://app.example.com',
			null,
			'c1',
			okTransport,
		);
		assert.equal(acceptedSignal.type, 'signal');
		assert.deepEqual(acceptedSignal.signal.ids, ['a', 'b']);

		const detailsSignal = await mod.passkeyCeremony(
			{
				op: 'signal',
				signal: {
					kind: 'details',
					rpId: 'app.example.com',
					userId: 'u1',
					name: 'alice',
					displayName: 'Alice',
				},
			},
			'https://app.example.com',
			'https://app.example.com',
			null,
			'c1',
			okTransport,
		);
		assert.equal(detailsSignal.type, 'signal');
		assert.equal(detailsSignal.signal.displayName, 'Alice');

		const badSignal = await mod.passkeyCeremony(
			{
				op: 'signal',
				signal: { kind: 'bogus', rpId: 'app.example.com', userId: 'u1' },
			},
			'https://app.example.com',
			'https://app.example.com',
			null,
			'c1',
			okTransport,
		);
		assert.equal(badSignal.error?.[0], 'NotAllowedError');

		// related-origin well-known redirect + JSON stream success
		const seen = [];
		const redirectTransport = makeTransport((url) => {
			seen.push(url.href);
			if (url.pathname === '/.well-known/webauthn') {
				return {
					status: 302,
					headers: [['location', 'https://other.example/webauthn.json']],
					body: null,
				};
			}
			const bytes = new TextEncoder().encode(
				JSON.stringify({ origins: ['https://app.example.com'] }),
			);
			return {
				status: 200,
				headers: [['content-type', 'application/json; charset=utf-8']],
				body: new ReadableStream({
					start(controller) {
						controller.enqueue(bytes);
						controller.close();
					},
				}),
			};
		});
		const related = await mod.passkeyCeremony(
			{
				op: 'get',
				sameOriginWithAncestors: true,
				options: {
					rpId: 'related.example',
					challenge: new Uint8Array([1]).buffer,
					allow: [],
				},
			},
			'https://app.example.com',
			'https://app.example.com',
			makeDoc(),
			'c1',
			redirectTransport,
			'TestAgent/1.0',
		);
		assert.equal(related.type, 'get');
		assert.equal(related.rpId, 'related.example');
		assert.equal(seen.length, 2);

		// wrong content-type on /.well-known/webauthn is refused
		const badTypeTransport = makeTransport(() => ({
			status: 200,
			headers: [['content-type', 'text/plain']],
			body: JSON.stringify({ origins: ['https://app.example.com'] }),
		}));
		const refusedType = await mod.passkeyCeremony(
			{
				op: 'get',
				sameOriginWithAncestors: true,
				options: {
					rpId: 'related.example',
					challenge: new Uint8Array([1]).buffer,
					allow: [],
				},
			},
			'https://app.example.com',
			'https://app.example.com',
			makeDoc(),
			'c1',
			badTypeTransport,
			'TestAgent/1.0',
		);
		assert.ok('error' in refusedType);
	} finally {
		cleanup();
	}
});
