import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadCredentialsWithHooks() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as CredentialsModule, DECLINED } from './src/inject/dom/modules/Credentials.ts';
				export { setDeferredImpl, setPasskeysImpl } from './src/inject/dom/deferred';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
		plugins: [
			{
				name: 'credentials-stubs',
				setup(build) {
					const stubs = [
						[/inject\/Module$/, 'Module'],
						[/modules\/Proxy$/, 'Proxy'],
						[/nativeErrors$/, 'nativeErrors'],
						[/ownCollections$/, 'ownCollections'],
						[/deferred$/, 'deferred'],
						[/passkeysLazy$/, 'passkeysLazy'],
						[/ServiceWorker$/, 'ServiceWorker'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							Proxy: `
								export default class ProxyModule {}
								export function memberName(fn) { return fn.name.replace(/^get /, ''); }
							`,
							nativeErrors: `export const withStack = (err) => err;`,
							ownCollections: `
								export class LazyWeakMap extends WeakMap {}
								export class LazyWeakSet extends WeakSet {}
							`,
							deferred: `
								let deferredImpl = () => { throw new Error('missing deferred'); };
								let passkeysImpl = () => { throw new Error('missing passkeys'); };
								export function setDeferredImpl(fn) { deferredImpl = fn; }
								export function setPasskeysImpl(fn) { passkeysImpl = fn; }
								export function deferred(name) { return deferredImpl(name); }
								export function passkeysPart() { return passkeysImpl(); }
							`,
							passkeysLazy: `export const REALM = ['Uint8Array'];`,
							ServiceWorker: `export function trustworthy(u) { return u.protocol === 'https:'; }`,
						};
						return { loader: 'js', contents: defs[args.path] ?? '' };
					});
				},
			},
		],
	});
	const mod = await import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
	return mod;
}

const proxyModule = {
	wrapFunction: (native, wrap) =>
		function (...args) {
			return wrap(native, this, args);
		},
	standInClass: (mock) => mock,
	orderLike() {},
};

class FakeDOMException extends Error {
	constructor(message, name) {
		super(message);
		this.name = name;
	}
}

function makeFakeGlobal({ passkeys = false } = {}) {
	const calls = [];
	class FakeCredential {}
	Object.defineProperties(FakeCredential.prototype, {
		id: {
			configurable: true,
			enumerable: true,
			get() {
				return 'native-id';
			},
		},
		type: {
			configurable: true,
			enumerable: true,
			get() {
				return 'native-type';
			},
		},
	});
	class FakeIdentityCredential extends FakeCredential {}
	Object.defineProperties(FakeIdentityCredential.prototype, {
		token: {
			configurable: true,
			enumerable: true,
			get() {
				return 'native-token';
			},
		},
		isAutoSelected: {
			configurable: true,
			enumerable: true,
			get() {
				return false;
			},
		},
		configURL: {
			configurable: true,
			enumerable: true,
			get() {
				return '';
			},
		},
	});
	FakeIdentityCredential.disconnect = async () => 'native-disconnect';
	class FakeIdentityProvider {}
	FakeIdentityProvider.getUserInfo = async () => [];
	FakeIdentityProvider.close = () => 'native-close';
	FakeIdentityProvider.resolve = async () => 'native-resolve';
	class FakeNavigatorLogin {}
	FakeNavigatorLogin.prototype.setStatus = async () => {
		throw new TypeError('Illegal invocation');
	};
	class FakeCredentialsContainer {}
	FakeCredentialsContainer.prototype.get = async (opts) => {
		calls.push(['nativeGet', opts]);
		return 'native-get';
	};
	FakeCredentialsContainer.prototype.create = async (opts) => {
		calls.push(['nativeCreate', opts]);
		return 'native-create';
	};
	FakeCredentialsContainer.prototype.store = async () => 'native-store';
	FakeCredentialsContainer.prototype.preventSilentAccess = async () =>
		'native-psa';
	class FakePublicKeyCredential {}
	FakePublicKeyCredential.signalUnknownCredential = async (opts) => {
		calls.push(['signalUnknownCredential', opts]);
		return 'signal-ok';
	};
	class FakeEventTarget {}
	FakeEventTarget.prototype.addEventListener = () => {};
	class FakeNavigator {}
	const nativeLogin = new FakeNavigatorLogin();
	Object.defineProperty(FakeNavigator.prototype, 'login', {
		configurable: true,
		enumerable: true,
		get() {
			return nativeLogin;
		},
	});
	const nav = new FakeNavigator();
	nav.credentials = new FakeCredentialsContainer();

	const g = {
		Promise,
		TypeError,
		DOMException: FakeDOMException,
		Object,
		JSON,
		Array,
		Uint8Array,
		EventTarget: FakeEventTarget,
		Navigator: FakeNavigator,
		navigator: nav,
		Credential: FakeCredential,
		IdentityCredential: FakeIdentityCredential,
		IdentityProvider: FakeIdentityProvider,
		NavigatorLogin: FakeNavigatorLogin,
		CredentialsContainer: FakeCredentialsContainer,
		PublicKeyCredential: FakePublicKeyCredential,
		location: { hostname: 'proxy.example' },
	};
	const client = {
		global: g,
		passkeys,
		origin: 'https://a.example',
		url: { url: new URL('https://a.example/page') },
		ancestorOrigins: () => ['https://a.example'],
		getModule(Mod) {
			if (Mod.name === 'ProxyModule') return proxyModule;
			return null;
		},
	};
	return {
		g,
		client,
		calls,
		FakeCredentialsContainer,
		FakePublicKeyCredential,
		FakeNavigatorLogin,
	};
}

test('CredentialsModule stands in FedCM globals, guards credential calls, and delegates WebAuthn through relyingPartyGuard', async () => {
	const { CredentialsModule, setDeferredImpl } =
		await loadCredentialsWithHooks();
	const {
		g,
		client,
		calls,
		FakeCredentialsContainer,
		FakePublicKeyCredential,
	} = makeFakeGlobal({ passkeys: false });

	const deferredCalls = [];
	setDeferredImpl((name) => {
		deferredCalls.push(name);
		if (name === 'identityFlow') {
			return () => ({
				disconnect: async (opts) => ({ disconnected: opts }),
				runIdentity: async () => ({ token: 'tok' }),
			});
		}
		if (name === 'loginStatus') {
			return (args) => Promise.resolve({ status: args[0] });
		}
		if (name === 'relyingPartyGuard') {
			return () => (call, args, path, kind) => {
				deferredCalls.push(['guard', path, kind]);
				return call(args);
			};
		}
		if (name === 'credentialGet') {
			return (ctx, target, that, args) => ctx.browserGet(target, that, args);
		}
		if (name === 'credentialStore') {
			return (ctx) => ctx.ownStore();
		}
		if (name === 'preventSilentAccess') {
			return () => Promise.resolve('psa-guarded');
		}
		if (name === 'ownStoreRefusal') {
			return () => null;
		}
		throw new Error('unexpected deferred: ' + name);
	});

	new CredentialsModule(client).apply();

	// FedCM statics
	assert.deepEqual(
		await g.IdentityCredential.disconnect({ accountHint: 'u' }),
		{
			disconnected: { accountHint: 'u' },
		},
	);
	await assert.rejects(() => g.IdentityProvider.getUserInfo({}), {
		name: 'NetworkError',
	});
	assert.equal(g.IdentityProvider.close(), undefined);
	await assert.rejects(() => g.IdentityProvider.resolve('t'), {
		name: 'NotAllowedError',
	});

	// navigator.login stand-in and setStatus
	assert.deepEqual(await g.navigator.login.setStatus('logged-in'), {
		status: 'logged-in',
	});
	await assert.rejects(() => g.NavigatorLogin.prototype.setStatus.call({}), {
		name: 'TypeError',
	});

	// credentials container get / create / store / preventSilentAccess + PublicKeyCredential static
	const cc = new FakeCredentialsContainer();
	assert.equal(await cc.get({ publicKey: {} }), 'native-get');
	assert.equal(await cc.create({ publicKey: {} }), 'native-create');
	assert.equal(await cc.store({}), null);
	assert.equal(await cc.preventSilentAccess(), 'psa-guarded');
	assert.equal(
		await FakePublicKeyCredential.signalUnknownCredential({
			rpId: 'a.example',
		}),
		'signal-ok',
	);
	assert.ok(calls.some((c) => c[0] === 'nativeGet'));
	assert.ok(calls.some((c) => c[0] === 'nativeCreate'));
	assert.ok(calls.some((c) => c[0] === 'signalUnknownCredential'));
	assert.ok(
		deferredCalls.some(
			(c) => Array.isArray(c) && c[0] === 'guard' && c[2] === 'get',
		),
	);
	assert.ok(
		deferredCalls.some(
			(c) => Array.isArray(c) && c[0] === 'guard' && c[2] === 'create',
		),
	);
	assert.ok(
		deferredCalls.some(
			(c) => Array.isArray(c) && c[0] === 'guard' && c[2] === 'signal',
		),
	);
});

test('CredentialsModule declines passkey calls with NotAllowedError when passkeysPart fails to load', async () => {
	const { CredentialsModule, DECLINED, setPasskeysImpl, setDeferredImpl } =
		await loadCredentialsWithHooks();
	const { client, FakeCredentialsContainer } = makeFakeGlobal({
		passkeys: true,
	});
	setDeferredImpl(() => {
		throw new Error('deferred unavailable');
	});
	setPasskeysImpl(() => {
		throw new Error('passkeys load failed');
	});

	const origError = console.error;
	console.error = () => {};
	try {
		new CredentialsModule(client).apply();
		const cc = new FakeCredentialsContainer();
		await assert.rejects(() => cc.create({ publicKey: {} }), {
			name: 'NotAllowedError',
			message: DECLINED,
		});
		await assert.rejects(() => cc.get({ publicKey: {} }), {
			name: 'NotAllowedError',
			message: DECLINED,
		});
	} finally {
		console.error = origError;
	}
});
