import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const built = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'node20',
		write: false,
		plugins: [
			{
				name: 'passkeys-stubs',
				setup(build) {
					build.onResolve({ filter: /^\.\/modules\/Permissions$/ }, (args) => ({
						path: args.path,
						namespace: 'stub',
					}));
					build.onLoad({ filter: /Permissions$/, namespace: 'stub' }, () => ({
						contents: 'export default class PermissionsModule {}',
						loader: 'js',
					}));
					build.onResolve(
						{ filter: /^\.\.\/modules\/WebTransport$/ },
						(args) => ({ path: args.path, namespace: 'stub' }),
					);
					build.onLoad({ filter: /WebTransport$/, namespace: 'stub' }, () => ({
						contents: `
							export const bufferLength = (b) => b.byteLength;
							export const isView = ArrayBuffer.isView;
							export const later = (fn, ms) => setTimeout(fn, ms);
							export const cancel = (id) => clearTimeout(id);
						`,
						loader: 'js',
					}));
				},
			},
		],
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

function makePasskeysContext(uv) {
	const abortedGetter = Object.getOwnPropertyDescriptor(
		AbortSignal.prototype,
		'aborted',
	).get;
	const reasonGetter = Object.getOwnPropertyDescriptor(
		AbortSignal.prototype,
		'reason',
	).get;
	return {
		client: {
			global: globalThis,
			passkeys: { uv, testing: true },
			routedClient: () => null,
			getModule: () => undefined,
			origin: 'https://example.test',
			ancestorOrigins: () => [],
		},
		proxyModule: {},
		container: {},
		guard: (call, args) => call(args),
		natives: [() => Promise.resolve(null), () => Promise.resolve(null)],
		PublicKeyCredential: function PublicKeyCredential() {},
		realm: {
			Promise,
			TypeError,
			DOMException,
			Object,
			Array,
			ArrayBuffer,
			Uint8Array,
			Proxy,
			WeakMap,
			Symbol,
			String,
		},
		signal: [
			abortedGetter,
			reasonGetter,
			AbortSignal.prototype.addEventListener,
		],
		identity: () => Promise.resolve(null),
	};
}

test('passkeysLazy REALM exports the required document constructors', async () => {
	const { REALM } = await loadModule('src/inject/dom/passkeysLazy.ts');
	assert.deepEqual(
		[...REALM],
		[
			'Array',
			'ArrayBuffer',
			'Uint8Array',
			'Proxy',
			'WeakMap',
			'Symbol',
			'String',
		],
	);
});

test('passkeys statics answer availability and client capabilities for STomp', async () => {
	const { passkeys } = await loadModule('src/inject/dom/passkeys.ts');

	const apiUvTrue = passkeys(makePasskeysContext(true));
	assert.equal(
		await apiUvTrue.statics('isConditionalMediationAvailable', () => {}, []),
		true,
	);
	assert.equal(
		await apiUvTrue.statics(
			'isUserVerifyingPlatformAuthenticatorAvailable',
			() => {},
			[],
		),
		true,
	);

	const capsFromNative = await apiUvTrue.statics(
		'getClientCapabilities',
		() =>
			Promise.resolve({
				'extension:prf': false,
				passkeyPlatformAuthenticator: false,
				hybridTransport: true,
				conditionalGet: false,
			}),
		[],
	);
	assert.deepEqual(Object.keys(capsFromNative), [
		'extension:prf',
		'passkeyPlatformAuthenticator',
		'hybridTransport',
		'conditionalGet',
	]);
	assert.equal(capsFromNative['extension:prf'], true);
	assert.equal(capsFromNative.passkeyPlatformAuthenticator, true);
	assert.equal(capsFromNative.hybridTransport, false);
	assert.equal(capsFromNative.conditionalGet, true);

	// Fallback when uv is false and native getClientCapabilities rejects.
	const apiUvFalse = passkeys(makePasskeysContext(false));
	assert.equal(
		await apiUvFalse.statics(
			'isUserVerifyingPlatformAuthenticatorAvailable',
			() => {},
			[],
		),
		false,
	);
	const capsFallback = await apiUvFalse.statics(
		'getClientCapabilities',
		() => Promise.reject(new Error('unavailable')),
		[],
	);
	assert.equal(capsFallback.conditionalGet, true);
	assert.equal(capsFallback['extension:largeBlob'], true);
	assert.equal(capsFallback.passkeyPlatformAuthenticator, false);
	assert.equal(capsFallback.userVerifyingPlatformAuthenticator, false);

	// Fallback when native getClientCapabilities throws synchronously.
	const capsThrowFallback = await apiUvTrue.statics(
		'getClientCapabilities',
		() => {
			throw new TypeError('boom');
		},
		[],
	);
	assert.equal(capsThrowFallback.userVerifyingPlatformAuthenticator, true);
	assert.equal(capsThrowFallback.signalUnknownCredential, true);
});

test('passkeys signal statics enforce argument count and base64url validation', async () => {
	const { passkeys } = await loadModule('src/inject/dom/passkeys.ts');
	const api = passkeys(makePasskeysContext(true));

	await assert.rejects(
		() => api.statics('signalUnknownCredential', () => {}, []),
		/1 argument required, but only 0 present/,
	);
	await assert.rejects(
		() =>
			api.statics('signalUnknownCredential', () => {}, [
				{ rpId: 'example.test', credentialId: 'abc=' },
			]),
		/Invalid base64url string for credentialId/,
	);
	await assert.rejects(
		() =>
			api.statics('signalUnknownCredential', () => {}, [
				{ rpId: 'example.test', credentialId: 'a' },
			]),
		/Invalid base64url string for credentialId/,
	);
	await assert.rejects(
		() =>
			api.statics('signalAllAcceptedCredentials', () => {}, [
				{
					rpId: 'example.test',
					userId: 'valid-id',
					allAcceptedCredentialIds: ['good', 'bad+char'],
				},
			]),
		/Invalid base64url string for allAcceptedCredentialIds/,
	);
});
