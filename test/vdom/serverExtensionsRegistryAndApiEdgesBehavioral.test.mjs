import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import esbuild from 'esbuild';

let instanceSeq = 0;

async function loadModule(relPath, stubs = {}) {
	const seq = ++instanceSeq;
	const absEntry = path.resolve(relPath);
	const plugin = {
		name: 'stub-loader',
		setup(build) {
			build.onResolve({ filter: /.*/ }, (args) => {
				if (Object.prototype.hasOwnProperty.call(stubs, args.path)) {
					return { path: args.path, namespace: 'stub' };
				}
				return null;
			});
			build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => ({
				contents: stubs[args.path],
				loader: 'js',
			}));
		},
	};
	const built = await esbuild.build({
		stdin: {
			contents: `// instance ${seq}\nexport * from ${JSON.stringify(absEntry)};\n`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [plugin],
	});
	const code = built.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${seq}`;
	return import(url);
}

test('extensions/registry covers sitePattern, registrationEntry, and userScriptEntry', async () => {
	const mod = await loadModule('src/server/extensions/registry.ts', {
		'./store': `
			export const mimeOf = () => 'application/octet-stream';
			export const extensionState = { get: async () => undefined, put: async () => {}, forget: async () => {} };
			export const records = { all: async () => [], get: async () => undefined, put: async () => {}, delete: async () => {} };
			export const storageAreas = { get: async () => ({}), apply: async () => {}, forget: async () => {} };
			export const files = { save: async () => {}, bytes: async () => null, text: async () => null, forget: async () => {} };
			export const scriptCache = (id) => 'scripts:' + id;
		`,
	});

	// sitePattern validation.
	assert.equal(
		mod.sitePattern(' https://*.example.org:8443/* '),
		'https://*.example.org:8443/*',
	);
	assert.equal(mod.sitePattern('*://*/*'), '*://*/*');
	assert.equal(
		mod.sitePattern('http://localhost:3000/app/*'),
		'http://localhost:3000/app/*',
	);
	assert.throws(() => mod.sitePattern('ftp://example.org/*'), /Invalid host\./);
	assert.throws(() => mod.sitePattern('https://example.org'), /Invalid host\./);
	assert.throws(() => mod.sitePattern(''), /Invalid host\./);

	// registrationEntry defaults, validation, and path cleaning.
	assert.throws(
		() => mod.registrationEntry({ id: '' }),
		/Invalid content script id/,
	);
	assert.throws(
		() => mod.registrationEntry({ id: '_internal' }),
		/Invalid content script id/,
	);
	const reg = mod.registrationEntry({
		id: 'my-script',
		matches: ['https://example.com/*'],
		js: ['/a/b.js'],
		css: ['./style.css'],
		matchOriginAsFallback: true,
	});
	assert.equal(reg.id, 'my-script');
	assert.ok(reg.key.startsWith('r'));
	assert.equal(reg.runAt, 'document_idle');
	assert.equal(reg.world, 'ISOLATED');
	assert.equal(reg.allFrames, false);
	assert.equal(reg.local, 'origin');
	assert.equal(reg.persistAcrossSessions, true);
	assert.deepEqual(reg.js, ['a/b.js']);
	assert.deepEqual(reg.css, ['style.css']);

	// userScriptEntry defaults, inline code prefix, and file cleaning.
	assert.throws(
		() => mod.userScriptEntry({ id: '' }),
		/Invalid user script id/,
	);
	assert.throws(
		() => mod.userScriptEntry({ id: '_bad' }),
		/Invalid user script id/,
	);
	const us = mod.userScriptEntry({
		id: 'u1',
		matches: ['https://example.com/*'],
		includeGlobs: ['*foo*'],
		excludeGlobs: ['*bar*'],
		js: [{ code: 'alert(1);' }, { file: '/lib/helper.js' }],
	});
	assert.equal(us.id, 'u1');
	assert.ok(us.key.startsWith('u'));
	assert.equal(us.world, 'USER_SCRIPT');
	assert.deepEqual(us.includeGlobs, ['*foo*']);
	assert.deepEqual(us.excludeGlobs, ['*bar*']);
	assert.deepEqual(us.js, ['\0code:alert(1);', 'lib/helper.js']);
});

test('extensions/api covers errorText, extensionCommand dispatch, and extensionApi auth guards', async () => {
	const forgotten = [];
	const calls = [];
	const prevSelf = globalThis.self;
	globalThis.self = {
		clients: {
			get: async (id) =>
				id === 'page1'
					? { id: 'page1', type: 'window', url: 'https://proxy.example/ext' }
					: { id, type: 'window', url: 'https://example.com/' },
		},
	};
	globalThis.__extApiTest = { forgotten, calls };
	try {
		const { ExtensionError } = await loadModule('src/extensions/types.ts');
		globalThis.__extApiTest.ExtensionError = ExtensionError;
		const { errorText, extensionCommand, extensionApi } = await loadModule(
			'src/server/extensions/api.ts',
			{
				'../../extensions/types': `
					export const ExtensionError = globalThis.__extApiTest.ExtensionError;
					export const CONTENT_SCRIPT_ROUTE = 'cs';
				`,
				'./contentScripts': `
						export const definition = async () => null;
						export const documentToken = async (id, client) => 'tok:' + id + ':' + client;
						export const fileBody = async () => null;
						export const injectionSource = async () => '';
						export const isolatedSource = async () => '';
						export const worldDefinition = async () => null;
					`,
				'./fetchEvents': `export const fetchEvents = { forget: (id) => globalThis.__extApiTest.forgotten.push('fe:' + id) };`,
				'./webRequest': `export const webRequests = { forget: (id) => globalThis.__extApiTest.forgotten.push('wr:' + id) };`,
				'./store': `export const scriptCache = (id) => 'scripts:' + id;`,
				'./webstore': `export const storeCall = async (_r, _c, _cl, _u, area, call, args) => ({ status: 200, body: { value: { area, call, args } } });`,
			},
		);

		// errorText formatting.
		assert.equal(
			errorText(new ExtensionError('bad-source', 'nope')),
			'[ext:bad-source] nope',
		);
		assert.equal(errorText(new Error('plain')), 'plain');
		assert.equal(errorText(42), '42');

		const registry = {
			developerMode: false,
			ready: async () => {},
			sweepThemes: async () => {},
			list: async () => ['ext1'],
			setEnabled: async (id, en) => {
				calls.push(['enable', id, en]);
				return { id, enabled: en };
			},
			remove: async (id) => calls.push(['remove', id]),
			placeClient: (c, t) => calls.push(['place', c, t]),
			expectNavigation: (u, t) => calls.push(['expect', u, t]),
			setDeveloperMode: async (on) => {
				calls.push(['devMode', on]);
				return on;
			},
			setPinned: async (id, p) => {
				calls.push(['pin', id, p]);
				return p;
			},
			storage: async (id, area, call, args) => ({ id, area, call, args }),
		};

		// extensionCommand dispatch & forget on disable/remove.
		assert.deepEqual(
			await extensionCommand(
				registry,
				{ op: 'list' },
				async () => new Uint8Array(),
			),
			['ext1'],
		);
		await extensionCommand(
			registry,
			{ op: 'enable', id: 'e1', enabled: false },
			async () => new Uint8Array(),
		);
		assert.deepEqual(forgotten, ['wr:e1', 'fe:e1']);
		forgotten.length = 0;
		await extensionCommand(
			registry,
			{ op: 'remove', id: 'e2' },
			async () => new Uint8Array(),
		);
		assert.deepEqual(forgotten, ['wr:e2', 'fe:e2']);
		await extensionCommand(
			registry,
			{ op: 'place', client: 'c1', tabId: 3.5 },
			async () => new Uint8Array(),
		);
		await extensionCommand(
			registry,
			{ op: 'place', client: 'c1', tabId: 7 },
			async () => new Uint8Array(),
		);
		assert.deepEqual(
			calls.filter((c) => c[0] === 'place'),
			[['place', 'c1', 7]],
		);
		assert.equal(
			await extensionCommand(
				registry,
				{ op: 'developerMode' },
				async () => new Uint8Array(),
			),
			false,
		);
		assert.equal(
			await extensionCommand(
				registry,
				{ op: 'developerMode', on: true },
				async () => new Uint8Array(),
			),
			true,
		);
		await assert.rejects(
			() =>
				extensionCommand(
					registry,
					{ op: 'noSuchOp' },
					async () => new Uint8Array(),
				),
			/\[ext:unsupported\]/,
		);

		const makeReq = (body, method = 'POST') =>
			new Request('https://proxy.example/extapi', {
				method,
				body:
					method === 'GET'
						? undefined
						: typeof body === 'string'
							? body
							: JSON.stringify(body),
			});

		// Method & JSON guards.
		assert.equal(
			(
				await extensionApi(
					registry,
					makeReq({}, 'GET'),
					'c1',
					'/d/',
					(u) => u,
					(s) => s,
					(s) => s,
				)
			).status,
			405,
		);
		assert.equal(
			(
				await extensionApi(
					registry,
					makeReq('{bad'),
					'c1',
					'/d/',
					(u) => u,
					(s) => s,
					(s) => s,
				)
			).status,
			400,
		);
		assert.equal(
			(
				await extensionApi(
					registry,
					makeReq([1, 2]),
					'c1',
					'/d/',
					(u) => u,
					(s) => s,
					(s) => s,
				)
			).status,
			400,
		);

		// store:true requires matching store token.
		assert.equal(
			(
				await extensionApi(
					registry,
					makeReq({
						store: true,
						token: 'wrong',
						area: 'management',
						call: 'getAll',
						args: [],
					}),
					'c1',
					'/d/',
					(u) => u,
					(s) => s,
					(s) => s,
				)
			).status,
			403,
		);
		const storeOk = await extensionApi(
			registry,
			makeReq({
				store: true,
				token: 'tok:store:/d/:c1',
				area: 'management',
				call: 'getAll',
				args: [],
			}),
			'c1',
			'/d/',
			(u) => u,
			(s) => s,
			(s) => s,
		);
		assert.equal(storeOk.status, 200);
		assert.deepEqual(await storeOk.json(), {
			value: { area: 'management', call: 'getAll', args: [] },
		});

		// Content document token allowed for storage, refused for other areas.
		assert.equal(
			(
				await extensionApi(
					registry,
					makeReq({
						ext: 'e1',
						token: 'tok:e1:c1',
						area: 'dnr',
						call: 'x',
						args: [],
					}),
					'c1',
					'/d/',
					(u) => u,
					(s) => s,
					(s) => s,
				)
			).status,
			403,
		);
		const storageOk = await extensionApi(
			registry,
			makeReq({
				ext: 'e1',
				token: 'tok:e1:c1',
				area: 'storage',
				call: 'get',
				args: ['local', null],
			}),
			'c1',
			'/d/',
			(u) => u,
			(s) => s,
			(s) => s,
		);
		assert.equal(storageOk.status, 200);
		assert.deepEqual(await storageOk.json(), {
			value: { id: 'e1', area: 'local', call: 'get', args: [null] },
		});
	} finally {
		globalThis.self = prevSelf;
		delete globalThis.__extApiTest;
	}
});
