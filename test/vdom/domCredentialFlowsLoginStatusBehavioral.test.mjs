import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadCredentialFlows() {
	const stubs = {
		'../../partition': `
			export function registrableDomain(h) { return h; }
			export function siteOf(u) { return u.origin; }
		`,
		'../../routeURL': 'export function routeXHR(u) { return u.href; }',
		'../../StompURL':
			'export default class StompURL { constructor(u) { this.href = u; } }',
		'../../transport/messages': `
			export const IDENTITY_CLOSED = -1;
			export const IDENTITY_GONE = -2;
			export const LOAD_HEADER = 'x-load';
			export const OPAQUE_HEADER = 'x-opaque';
			export const PERMISSION = 'perm';
			export function postToPort(p, d) { p.postMessage(d); }
		`,
		'../../transport/ports': `
			export function closePort(p) { p.close?.(); }
			export function listenOn() {}
			export function onPort() {}
			export function privateChannel() { return [{ postMessage() {}, close() {} }, {}]; }
		`,
		'../modules/Proxy': `
			export function requiredArgumentsMessage(got, need, iface, fn) {
				return "Failed to execute '" + fn + "' on '" + iface + "': " + need + " argument required, but only " + got + " present.";
			}
		`,
		'../modules/Unroute':
			'export function scopePrefix() { return "https://proxy.invalid/stomp/"; }',
		'../modules/WebTransport': `
			export function later(fn, ms) { return setTimeout(fn, ms); }
			export function now() { return Date.now(); }
			export function random() { return 0.5; }
		`,
		'../nativeErrors': 'export function withStack(e) { return e; }',
		'../rewriter':
			'export function getPublicSuffix(h) { return h.split(".").pop(); }',
		'./loadGrants': `
			export async function loadFetch() { throw new Error('network disabled'); }
			export function loadSource() { return null; }
		`,
		'./modules/Credentials': 'export const DECLINED = {};',
	};
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/inject/dom/credentialFlows.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-cred-deps',
				setup(build) {
					build.onResolve({ filter: /.*/ }, (args) => {
						if (Object.hasOwn(stubs, args.path)) {
							return { path: args.path, namespace: 'stub' };
						}
						return null;
					});
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => ({
						contents: stubs[args.path],
						loader: 'js',
					}));
				},
			},
		],
	});
	const code = result.outputFiles[0].text;
	const encoded = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${encoded}`);
}

test('loginStatus validates required arg and LoginStatus enum values', async () => {
	const { loginStatus } = await loadCredentialFlows();
	const typeError = (msg) => new TypeError(msg);

	await assert.rejects(
		() => loginStatus([], Promise, typeError),
		/1 argument required/,
	);
	await assert.rejects(
		() => loginStatus(['pending'], Promise, typeError),
		/not a valid enum value of type LoginStatus/,
	);
	assert.equal(await loginStatus(['logged-in'], Promise, typeError), undefined);
	assert.equal(
		await loginStatus(['logged-out'], Promise, typeError),
		undefined,
	);
	assert.equal(
		await loginStatus([{ toString: () => 'logged-in' }], Promise, typeError),
		undefined,
	);
});

test('identityFlow.disconnect rejects malformed options and missing config with NetworkError', async () => {
	const { identityFlow } = await loadCredentialFlows();
	const flow = identityFlow({
		client: {
			url: { url: new URL('https://rp.example/') },
			routedClient: () => null,
			calledClient: () => null,
		},
		PagePromise: Promise,
		domException: (msg, name) => new DOMException(msg, name),
		typeError: (msg) => new TypeError(msg),
		abortReason: () => undefined,
		makeCredential: (token, isAutoSelected, configURL) => ({
			token,
			isAutoSelected,
			configURL,
		}),
		IdentityCredentialError: undefined,
		parse: JSON.parse,
		isArray: Array.isArray,
	});

	for (const bad of [
		null,
		{},
		{ configURL: 'https://idp.example/cfg.json', clientId: 'c1' },
		{
			configURL: 'not-a-url',
			clientId: 'c1',
			accountHint: 'a1',
		},
		{
			configURL: 'https://idp.example/cfg.json',
			clientId: 'c1',
			accountHint: 'a1',
		},
	]) {
		await assert.rejects(
			() => flow.disconnect(bad),
			(err) => err?.name === 'NetworkError',
		);
	}
});
