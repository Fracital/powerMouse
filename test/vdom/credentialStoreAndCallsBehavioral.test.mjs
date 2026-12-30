import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = process.cwd();

async function bundleAndImport(entryFile) {
	const result = await esbuild.build({
		entryPoints: [path.resolve(root, entryFile)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const dataUrl =
		'data:text/javascript;base64,' +
		Buffer.from(code).toString('base64') +
		`#${Math.random()}`;
	return import(dataUrl);
}

function makeContext(overrides = {}) {
	return {
		client: {
			global: { navigator: { credentials: {} } },
			ancestorOrigins: () => [],
		},
		PagePromise: Promise,
		domException: (message, name) =>
			Object.assign(new Error(message), { name }),
		identityFlow: () => ({ preventSilent() {} }),
		browserGet: () => 'browser',
		ownStore: async () => 'own',
		runIdentity: () => 'fedcm',
		reject: (error) => Promise.reject(error),
		...overrides,
	};
}

test('dom/credentialStore: ownStoreRefusal distinguishes top, same-origin, and cross-origin ancestors', async () => {
	const { ownStoreRefusal } = await bundleAndImport(
		'src/inject/dom/credentialStore.ts',
	);
	assert.equal(ownStoreRefusal([], 'https://a.test'), null);
	assert.equal(
		ownStoreRefusal(['https://a.test'], 'https://a.test')?.[1],
		'NotSupportedError',
	);
	assert.equal(
		ownStoreRefusal(
			['https://a.test', 'https://b.test'],
			'https://a.test',
		)?.[1],
		'NotAllowedError',
	);
});

test('dom/credentialCalls: credentialGet, credentialStore, and preventSilentAccess', async () => {
	const { credentialGet, credentialStore, preventSilentAccess } =
		await bundleAndImport('src/inject/dom/credentialCalls.ts');

	const seen = [];
	const ctx = makeContext({
		browserGet: (_t, _that, args) => {
			seen.push({ kind: 'browser', options: args[0] });
			return 'browser-res';
		},
		ownStore: async () => {
			seen.push({ kind: 'own' });
			return 'own-res';
		},
		runIdentity: (identity, signal, mediation) => {
			seen.push({ kind: 'identity', identity, signal, mediation });
			return 'id-res';
		},
	});

	assert.equal(
		credentialGet(ctx, () => {}, null, [null]),
		'browser-res',
	);

	// Getter throw rejects cleanly.
	const badOptions = {};
	Object.defineProperty(badOptions, 'federated', {
		get() {
			throw new Error('getter-boom');
		},
	});
	await assert.rejects(
		() => credentialGet(ctx, () => {}, null, [badOptions]),
		/getter-boom/,
	);

	// FedCM identity flow.
	assert.equal(
		credentialGet(ctx, () => {}, null, [
			{ identity: { providers: [] }, signal: 'sig', mediation: 'optional' },
		]),
		'id-res',
	);
	assert.equal(seen[seen.length - 1].kind, 'identity');
	assert.equal(seen[seen.length - 1].signal, 'sig');

	// Password alone hits ownStore.
	assert.equal(
		await credentialGet(ctx, () => {}, null, [{ password: true }]),
		'own-res',
	);

	// Password + publicKey awaits ownStore then pins options for browserGet.
	seen.length = 0;
	const res = await credentialGet(ctx, () => {}, null, [
		{ password: true, publicKey: { challenge: 'c' } },
	]);
	assert.equal(res, 'browser-res');
	assert.equal(seen[0].kind, 'own');
	assert.equal(seen[1].kind, 'browser');
	assert.equal(seen[1].options.password, false);
	assert.equal(seen[1].options.federated, undefined);
	assert.deepEqual(seen[1].options.publicKey, { challenge: 'c' });

	// credentialStore intercepts PasswordCredential/FederatedCredential only.
	seen.length = 0;
	const pw = { [Symbol.toStringTag]: 'PasswordCredential' };
	assert.equal(
		await credentialStore(ctx, () => 'native', null, [pw]),
		undefined,
	);
	assert.equal(seen.length, 1);
	assert.equal(
		credentialStore(ctx, () => 'native', null, [{}]),
		'native',
	);

	// preventSilentAccess checks ancestorOrigins and calls identityFlow().preventSilent().
	let prevented = 0;
	const creds = {};
	const topCtx = makeContext({
		client: {
			global: { navigator: { credentials: creds } },
			ancestorOrigins: () => [],
		},
		identityFlow: () => ({
			preventSilent() {
				prevented++;
			},
		}),
	});
	assert.equal(
		await preventSilentAccess(topCtx, () => {}, creds, []),
		undefined,
	);
	assert.equal(prevented, 1);

	const framedCtx = makeContext({
		client: {
			global: { navigator: { credentials: creds } },
			ancestorOrigins: () => ['https://parent.test'],
		},
	});
	await assert.rejects(
		() => preventSilentAccess(framedCtx, () => {}, creds, []),
		(err) => err.name === 'NotSupportedError',
	);
});
