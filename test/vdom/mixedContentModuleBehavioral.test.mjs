import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadMixedContentModule() {
	const stubs = {
		'../Module':
			'export default class Module { constructor(client) { this.client = client; } }',
		'../Client': 'export default class Client {}',
		'../mixedContentParts': `
			export const mixedContentParts = {
				noticeText: () => (notice, page) => ({
					level: notice.kind === 'upgraded' ? 'warn' : 'error',
					text: notice.kind + ':' + page + ':' + notice.url,
				}),
			};
		`,
	};
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/inject/modules/MixedContent.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		banner: {
			js: 'const isArray = Array.isArray; const reflectApply = Reflect.apply;',
		},
		plugins: [
			{
				name: 'stub-mixed-content-deps',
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

async function loadMixedContentNoticeKey() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/transport/messages.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const encoded = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${encoded}`);
}

test('MixedContentModule captures pristine console methods, listens for SW notices, and checks verdicts', async () => {
	const { default: MixedContentModule } = await loadMixedContentModule();
	const { MIXED_CONTENT_NOTICE } = await loadMixedContentNoticeKey();

	const errors = [];
	const warns = [];
	const fakeConsole = {
		error(...args) {
			errors.push(args);
		},
		warn(...args) {
			warns.push(args);
		},
	};

	const listeners = [];
	const topClient = { url: new URL('https://top.example/app') };
	const topGlobal = { __client: topClient };
	const client = {
		isDOM: true,
		url: new URL('https://sub.example/frame'),
		upgradeInsecureRequests: false,
		proxiedTop: topGlobal,
		names: { client: '__client' },
		global: {
			console: fakeConsole,
			document: { URL: 'https://sub.example/doc' },
		},
		onServiceWorkerMessage(fn) {
			listeners.push(fn);
		},
	};

	const mod = new MixedContentModule(client);
	mod.apply();

	// Replacing console methods after apply must not hide notices.
	fakeConsole.error = () => {
		throw new Error('replaced console.error called');
	};
	fakeConsole.warn = () => {
		throw new Error('replaced console.warn called');
	};

	// Non-object and non-array messages are ignored.
	for (const listener of listeners) {
		listener(null);
		listener('bad');
		listener({ [MIXED_CONTENT_NOTICE]: 'not-an-array' });
		listener({
			[MIXED_CONTENT_NOTICE]: [
				null,
				{
					kind: 'blocked',
					url: 'http://insecure.example/x.js',
					destination: 'script',
				},
				{
					kind: 'upgraded',
					url: 'http://insecure.example/a.png',
					destination: 'image',
				},
			],
		});
	}

	assert.equal(errors.length, 1);
	assert.equal(
		errors[0][0],
		'blocked:https://top.example/app:http://insecure.example/x.js',
	);
	assert.equal(warns.length, 1);
	assert.equal(
		warns[0][0],
		'upgraded:https://sub.example/doc:http://insecure.example/a.png',
	);

	// Verdict delegates to mixedContentVerdict with top URL and upgradeInsecureRequests.
	const blocked = mod.verdict(
		new URL('http://insecure.example/script.js'),
		'script',
	);
	assert.equal(blocked.action, 'block');

	// Non-DOM client falls back to client.url.toString() when reporting without a top.
	const workerErrors = [];
	const workerClient = {
		isDOM: false,
		url: new URL('https://worker.example/sw.js'),
		upgradeInsecureRequests: true,
		names: { client: '__client' },
		global: {
			console: {
				error: (msg) => workerErrors.push(msg),
				warn: () => {},
			},
		},
		onServiceWorkerMessage() {},
	};
	const workerMod = new MixedContentModule(workerClient);
	workerMod.apply();
	workerMod.report([
		{
			kind: 'blocked',
			url: 'http://insecure.example/y.js',
			destination: 'script',
		},
	]);
	assert.deepEqual(workerErrors, [
		'blocked:https://worker.example/sw.js:http://insecure.example/y.js',
	]);

	// Throwing document.URL falls back to client.url.toString().
	const fallbackErrors = [];
	const throwingDocClient = {
		isDOM: true,
		url: new URL('https://frame.example/fallback'),
		upgradeInsecureRequests: false,
		names: { client: '__client' },
		global: {
			console: {
				error: (msg) => fallbackErrors.push(msg),
				warn: () => {},
			},
			document: {
				get URL() {
					throw new Error('detached');
				},
			},
		},
		onServiceWorkerMessage() {},
	};
	const fallbackMod = new MixedContentModule(throwingDocClient);
	fallbackMod.apply();
	fallbackMod.report([
		{
			kind: 'blocked',
			url: 'http://insecure.example/z.js',
			destination: 'script',
		},
	]);
	assert.deepEqual(fallbackErrors, [
		'blocked:https://frame.example/fallback:http://insecure.example/z.js',
	]);
});
