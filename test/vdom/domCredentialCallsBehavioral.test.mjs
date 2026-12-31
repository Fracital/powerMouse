import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleCredentialCalls() {
	const result = await esbuild.build({
		entryPoints: [path.join(repoRoot, 'src/inject/dom/credentialCalls.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

function makeCtx({ ancestors = [], preventSilentErr = null } = {}) {
	const calls = {
		browserGet: [],
		ownStore: 0,
		runIdentity: [],
		preventSilent: 0,
	};
	const creds = { tag: 'credentials' };
	const ctx = {
		client: {
			global: { navigator: { credentials: creds } },
			ancestorOrigins: () => ancestors,
		},
		PagePromise: Promise,
		domException: (msg, name) => Object.assign(new Error(msg), { name }),
		identityFlow: () => ({
			preventSilent() {
				calls.preventSilent++;
				if (preventSilentErr) throw preventSilentErr;
			},
		}),
		browserGet(target, that, args) {
			calls.browserGet.push({ target, that, args });
			return 'browser-result';
		},
		ownStore() {
			calls.ownStore++;
			return Promise.resolve('store-result');
		},
		runIdentity(identity, signal, mediation) {
			calls.runIdentity.push({ identity, signal, mediation });
			return 'identity-result';
		},
		reject: (err) => Promise.reject(err),
	};
	return { ctx, calls, creds };
}

test('credentialGet handles non-objects, throwing getters, identity, ownStore, and pinning', async () => {
	const { credentialGet } = await bundleCredentialCalls();
	const nativeGet = () => {};

	// null / primitive passes directly to browserGet
	{
		const { ctx, calls, creds } = makeCtx();
		assert.equal(
			credentialGet(ctx, nativeGet, creds, [null]),
			'browser-result',
		);
		assert.equal(credentialGet(ctx, nativeGet, creds, [42]), 'browser-result');
		assert.equal(calls.browserGet.length, 2);
	}

	// throwing getter rejects cleanly
	{
		const { ctx, creds } = makeCtx();
		const evil = {};
		Object.defineProperty(evil, 'federated', {
			get() {
				throw new Error('getter boom');
			},
		});
		await assert.rejects(
			() => credentialGet(ctx, nativeGet, creds, [evil]),
			/getter boom/,
		);
	}

	// identity routes to runIdentity with signal and mediation
	{
		const { ctx, calls, creds } = makeCtx();
		const id = { providers: [] };
		const sig = { aborted: false };
		assert.equal(
			credentialGet(ctx, nativeGet, creds, [
				{ identity: id, signal: sig, mediation: 'optional' },
			]),
			'identity-result',
		);
		assert.deepEqual(calls.runIdentity, [
			{ identity: id, signal: sig, mediation: 'optional' },
		]);
	}

	// password alone routes to ownStore without calling browserGet
	{
		const { ctx, calls, creds } = makeCtx();
		assert.equal(
			await credentialGet(ctx, nativeGet, creds, [{ password: true }]),
			'store-result',
		);
		assert.equal(calls.ownStore, 1);
		assert.equal(calls.browserGet.length, 0);
	}

	// password + publicKey awaits ownStore then pins password=false / federated=undefined for browserGet
	{
		const { ctx, calls, creds } = makeCtx();
		const pk = { challenge: new Uint8Array([1]) };
		const out = await credentialGet(ctx, nativeGet, creds, [
			{ password: true, federated: { providers: [] }, publicKey: pk },
			'extra-arg',
		]);
		assert.equal(out, 'browser-result');
		assert.equal(calls.ownStore, 1);
		assert.equal(calls.browserGet.length, 1);
		const pinned = calls.browserGet[0].args[0];
		assert.equal(pinned.password, false);
		assert.equal(pinned.federated, undefined);
		assert.equal(pinned.publicKey, pk);
		assert.equal(calls.browserGet[0].args[1], 'extra-arg');
	}
});

test('credentialStore intercepts PasswordCredential and FederatedCredential only', async () => {
	const { credentialStore } = await bundleCredentialCalls();
	const { ctx, calls, creds } = makeCtx();
	let nativeCalled = 0;
	const nativeStore = function (arg) {
		nativeCalled++;
		return arg;
	};

	const pw = { [Symbol.toStringTag]: 'PasswordCredential' };
	const fed = { [Symbol.toStringTag]: 'FederatedCredential' };
	const other = { ok: true };

	assert.equal(await credentialStore(ctx, nativeStore, creds, [pw]), undefined);
	assert.equal(
		await credentialStore(ctx, nativeStore, creds, [fed]),
		undefined,
	);
	assert.equal(calls.ownStore, 2);
	assert.equal(nativeCalled, 0);

	assert.equal(credentialStore(ctx, nativeStore, creds, [other]), other);
	assert.equal(nativeCalled, 1);
});

test('preventSilentAccess checks receiver, ancestorOrigins, and delegates to identityFlow', async () => {
	const { preventSilentAccess } = await bundleCredentialCalls();
	const nativePSA = function () {
		return 'native-psa';
	};

	// Wrong receiver passes through to native
	{
		const { ctx, calls } = makeCtx();
		assert.equal(preventSilentAccess(ctx, nativePSA, {}, []), 'native-psa');
		assert.equal(calls.preventSilent, 0);
	}

	// Non-empty ancestorOrigins rejects with NotSupportedError
	{
		const { ctx, creds } = makeCtx({ ancestors: ['https://parent.test'] });
		await assert.rejects(
			() => preventSilentAccess(ctx, nativePSA, creds, []),
			(err) => err.name === 'NotSupportedError',
		);
	}

	// Proxied top calls identityFlow().preventSilent() and resolves undefined
	{
		const { ctx, calls, creds } = makeCtx({ ancestors: [] });
		assert.equal(
			await preventSilentAccess(ctx, nativePSA, creds, []),
			undefined,
		);
		assert.equal(calls.preventSilent, 1);
	}

	// Error from identityFlow().preventSilent() becomes rejected promise
	{
		const { ctx, creds } = makeCtx({
			ancestors: [],
			preventSilentErr: new Error('flow down'),
		});
		await assert.rejects(
			() => preventSilentAccess(ctx, nativePSA, creds, []),
			/flow down/,
		);
	}
});
