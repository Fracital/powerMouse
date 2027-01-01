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
		`stomp-passkeys-edges-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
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

const RELATED_GET = {
	op: 'get',
	sameOriginWithAncestors: true,
	options: {
		rpId: 'related.example',
		challenge: new Uint8Array([1, 2, 3]).buffer,
		allow: [],
	},
};

test('passkeyCeremony: wellKnown redirect, status, length, and body edge cases', async () => {
	const { mod, cleanup } = await loadPasskeysModule();
	try {
		const call = (transport) =>
			mod.passkeyCeremony(
				RELATED_GET,
				'https://app.example.com/login',
				'https://app.example.com',
				makeDoc(),
				'c1',
				transport,
				'EdgeAgent/1.0',
			);

		// Redirect without Location header fails.
		let cancelled = false;
		const missingLoc = await call(
			makeTransport(() => ({
				status: 302,
				headers: [],
				body: new ReadableStream({
					cancel() {
						cancelled = true;
					},
				}),
			})),
		);
		assert.ok('error' in missingLoc);
		assert.equal(cancelled, true);

		// Redirect downgrading to http: fails.
		const downgrade = await call(
			makeTransport(() => ({
				status: 307,
				headers: [['Location', 'http://other.example/webauthn.json']],
				body: null,
			})),
		);
		assert.ok('error' in downgrade);

		// Too many redirects (> 10 hops) fails.
		let hopCount = 0;
		const loop = await call(
			makeTransport((url) => {
				hopCount++;
				return {
					status: 301,
					headers: [['location', `https://related.example/hop-${hopCount}`]],
					body: url.href ? null : null,
				};
			}),
		);
		assert.ok('error' in loop);
		assert.equal(hopCount, 11);

		// Non-200 status fails.
		const notFound = await call(
			makeTransport(() => ({
				status: 404,
				headers: [['content-type', 'application/json']],
				body: '{}',
			})),
		);
		assert.ok('error' in notFound);

		// Content-Length above WELL_KNOWN_BYTES (256 KiB) fails before reading body.
		const tooLong = await call(
			makeTransport(() => ({
				status: 200,
				headers: [
					['Content-Type', 'application/json'],
					['Content-Length', String(256 * 1024 + 1)],
				],
				body: JSON.stringify({ origins: ['https://app.example.com'] }),
			})),
		);
		assert.ok('error' in tooLong);

		// Transport throwing returns an error reply.
		const thrown = await call(
			makeTransport(() => {
				throw new Error('network down');
			}),
		);
		assert.ok('error' in thrown);

		const okJson = JSON.stringify({ origins: ['https://app.example.com'] });
		const okBytes = new TextEncoder().encode(okJson);

		// Blob body succeeds.
		const fromBlob = await call(
			makeTransport(() => ({
				status: 200,
				headers: [['Content-Type', 'application/json']],
				body: new Blob([okJson], { type: 'application/json' }),
			})),
		);
		assert.equal(fromBlob.type, 'get');
		assert.equal(fromBlob.rpId, 'related.example');

		// ArrayBuffer body succeeds.
		const fromBuf = await call(
			makeTransport(() => ({
				status: 200,
				headers: [['content-type', 'application/json']],
				body: okBytes.buffer.slice(
					okBytes.byteOffset,
					okBytes.byteOffset + okBytes.byteLength,
				),
			})),
		);
		assert.equal(fromBuf.type, 'get');

		// TypedArray view body succeeds.
		const fromView = await call(
			makeTransport(() => ({
				status: 200,
				headers: [['content-type', 'application/json']],
				body: okBytes,
			})),
		);
		assert.equal(fromView.type, 'get');

		// Multi-chunk ReadableStream body succeeds.
		const mid = Math.floor(okBytes.byteLength / 2);
		const fromChunks = await call(
			makeTransport(() => ({
				status: 200,
				headers: [['content-type', 'application/json']],
				body: new ReadableStream({
					start(controller) {
						controller.enqueue(okBytes.subarray(0, mid));
						controller.enqueue(okBytes.subarray(mid));
						controller.close();
					},
				}),
			})),
		);
		assert.equal(fromChunks.type, 'get');

		// Oversized ReadableStream (> 256 KiB) cancels stream and fails.
		let overflowCancelled = false;
		const overflow = await call(
			makeTransport(() => ({
				status: 200,
				headers: [['content-type', 'application/json']],
				body: new ReadableStream({
					pull(controller) {
						controller.enqueue(new Uint8Array(256 * 1024 + 10));
					},
					cancel() {
						overflowCancelled = true;
					},
				}),
			})),
		);
		assert.ok('error' in overflow);
		assert.equal(overflowCancelled, true);
	} finally {
		cleanup();
	}
});

test('passkeyCeremony: create, get, signal, and appid validation edges', async () => {
	const { mod, cleanup } = await loadPasskeysModule();
	try {
		const challenge = new Uint8Array([1, 2, 3, 4]).buffer;
		const userId = new Uint8Array([9, 8]).buffer;

		// create: empty prf object, non-required largeBlob -> preferred, non-Buffer credBlob rejected.
		const created = await mod.passkeyCeremony(
			{
				op: 'create',
				sameOriginWithAncestors: true,
				options: {
					rpName: 'Example',
					user: { id: userId, name: 'alice', displayName: 'Alice' },
					challenge,
					algs: [-7],
					exclude: [],
					largeBlob: 'anything-else',
					prf: {},
				},
			},
			'https://app.example.com/login',
			'https://app.example.com',
			makeDoc(),
			'c1',
			okTransport,
		);
		assert.equal(created.type, 'create');
		assert.equal(created.options.largeBlob, 'preferred');
		assert.deepEqual(created.options.prf, {});

		const badCredBlob = await mod.passkeyCeremony(
			{
				op: 'create',
				sameOriginWithAncestors: true,
				options: {
					rpName: 'Example',
					user: { id: userId, name: 'alice', displayName: 'Alice' },
					challenge,
					algs: [-7],
					exclude: [],
					credBlob: 'not-an-arraybuffer',
				},
			},
			'https://app.example.com/login',
			'https://app.example.com',
			makeDoc(),
			'c1',
			okTransport,
		);
		assert.equal(badCredBlob.error?.[0], 'NotAllowedError');

		// get: largeBlob.read === true accepted; invalid largeBlob.write rejected.
		const readBlob = await mod.passkeyCeremony(
			{
				op: 'get',
				sameOriginWithAncestors: true,
				options: {
					challenge,
					allow: [],
					largeBlob: { read: true },
				},
			},
			'https://app.example.com/login',
			'https://app.example.com',
			makeDoc(),
			'c1',
			okTransport,
		);
		assert.equal(readBlob.type, 'get');
		assert.deepEqual(readBlob.options.largeBlob, { read: true });

		const badWriteBlob = await mod.passkeyCeremony(
			{
				op: 'get',
				sameOriginWithAncestors: true,
				options: {
					challenge,
					allow: [],
					largeBlob: { write: 'bad' },
				},
			},
			'https://app.example.com/login',
			'https://app.example.com',
			makeDoc(),
			'c1',
			okTransport,
		);
		assert.equal(badWriteBlob.error?.[0], 'NotAllowedError');

		// get: prf.byCredential as array or with oversized key is rejected.
		const arrByCred = await mod.passkeyCeremony(
			{
				op: 'get',
				sameOriginWithAncestors: true,
				options: {
					challenge,
					allow: [],
					prf: { byCredential: [] },
				},
			},
			'https://app.example.com/login',
			'https://app.example.com',
			makeDoc(),
			'c1',
			okTransport,
		);
		assert.equal(arrByCred.error?.[0], 'NotAllowedError');

		const longKeyByCred = await mod.passkeyCeremony(
			{
				op: 'get',
				sameOriginWithAncestors: true,
				options: {
					challenge,
					allow: [],
					prf: {
						byCredential: {
							['k'.repeat(1025)]: { first: new Uint8Array([1]).buffer },
						},
					},
				},
			},
			'https://app.example.com/login',
			'https://app.example.com',
			makeDoc(),
			'c1',
			okTransport,
		);
		assert.equal(longKeyByCred.error?.[0], 'NotAllowedError');

		// appid: http:// and malformed URL rejected with SecurityError.
		for (const appid of ['http://app.example.com/u2f', 'not a url']) {
			const res = await mod.passkeyCeremony(
				{
					op: 'get',
					sameOriginWithAncestors: true,
					options: { challenge, allow: [], appid },
				},
				'https://app.example.com/login',
				'https://app.example.com',
				makeDoc(),
				'c1',
				okTransport,
			);
			assert.equal(res.error?.[0], 'SecurityError');
		}

		// appid: exact host match on localhost (where domainOf is null) succeeds.
		const localAppId = await mod.passkeyCeremony(
			{
				op: 'get',
				sameOriginWithAncestors: true,
				options: {
					challenge,
					allow: [],
					appid: 'https://localhost/u2f',
				},
			},
			'https://localhost/login',
			'https://localhost',
			makeDoc(),
			'c1',
			okTransport,
		);
		assert.equal(localAppId.type, 'get');

		// signal: malformed accepted / details / unknown entries rejected.
		const badSignals = [
			{ kind: 'unknown', rpId: 'app.example.com', credentialId: 123 },
			{ kind: 'accepted', rpId: 'app.example.com', userId: 'u1', ids: [42] },
			{
				kind: 'details',
				rpId: 'app.example.com',
				userId: 'u1',
				name: 'alice',
			},
		];
		for (const signal of badSignals) {
			const res = await mod.passkeyCeremony(
				{ op: 'signal', signal },
				'https://app.example.com',
				'https://app.example.com',
				null,
				'c1',
				okTransport,
			);
			assert.equal(res.error?.[0], 'NotAllowedError');
		}
	} finally {
		cleanup();
	}
});
