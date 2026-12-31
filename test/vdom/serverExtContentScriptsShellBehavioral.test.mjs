import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModule(entry, name) {
	const outDir = join(
		tmpdir(),
		`stomp-${name}-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, `${name}.mjs`);
	await esbuild.build({
		entryPoints: [entry],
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

function installFakeIndexedDB() {
	const prev = globalThis.indexedDB;
	const stores = new Map();
	const ensureStore = (name) => {
		if (!stores.has(name)) stores.set(name, new Map());
		return stores.get(name);
	};
	const makeReq = (value) => {
		const req = { result: value, error: null, onsuccess: null, onerror: null };
		queueMicrotask(() => req.onsuccess?.({ target: req }));
		return req;
	};
	globalThis.indexedDB = {
		open: () => {
			const db = {
				objectStoreNames: { contains: (n) => stores.has(n) },
				createObjectStore: (n) => {
					ensureStore(n);
					return {};
				},
				transaction: (name) => {
					const storeName = Array.isArray(name) ? name[0] : name;
					const data = ensureStore(storeName);
					const tx = {
						oncomplete: null,
						onerror: null,
						onabort: null,
						error: null,
						objectStore: () => ({
							get: (k) => makeReq(data.get(k)),
							put: (v, k) => {
								data.set(k, v);
								return makeReq(k);
							},
							delete: (k) => {
								data.delete(k);
								return makeReq(undefined);
							},
						}),
					};
					queueMicrotask(() => tx.oncomplete?.({ target: tx }));
					return tx;
				},
			};
			const openReq = {
				result: db,
				error: null,
				onupgradeneeded: null,
				onsuccess: null,
				onerror: null,
			};
			queueMicrotask(() => {
				openReq.onupgradeneeded?.({ target: openReq });
				openReq.onsuccess?.({ target: openReq });
			});
			return openReq;
		},
	};
	return () => {
		if (prev === undefined) delete globalThis.indexedDB;
		else globalThis.indexedDB = prev;
	};
}

test('server extensions contentScripts: isolatedSource, definition, worldDefinition, fileBody, and injectionSource', async () => {
	const { mod, cleanup } = await loadModule(
		'src/server/extensions/contentScripts.ts',
		'contentScriptsHelpers',
	);
	try {
		assert.equal(
			mod.isolatedSource(
				'window.chrome.runtime.id; self.chrome.tabs; globalThis?.chrome.storage; mychrome.x;',
			),
			'chrome.runtime.id; chrome.tabs; chrome.storage; mychrome.x;',
		);
		assert.equal(
			mod.isolatedSource('plain code without it'),
			'plain code without it',
		);

		assert.equal(
			mod.definition('ext1', 'k1', 'MAIN', 'return 1;', false),
			'self.__extensionRuntime?.define("ext1","k1",function(){\nreturn 1;\n});',
		);
		assert.equal(
			mod.definition('ext1', 'k2', 'ISOLATED', 'return chrome;', true),
			'self.__extensionRuntime?.define("ext1","k2",function(chrome,browser,$result,$eval){\nreturn chrome;\n});',
		);

		const wd = mod.worldDefinition(
			'ext1',
			'k3',
			'console.log(1)',
			'chrome-extension://ext1/cs.js',
		);
		assert.equal(
			wd.includes('self.__extensionRuntime?.define("ext1","k3",'),
			true,
		);
		assert.equal(wd.includes('chrome-extension://ext1/cs.js'), true);

		assert.equal(
			mod.fileBody('var x = "a";'),
			'$result($eval("var x = \\"a\\";"));',
		);
		assert.equal(
			mod.injectionSource('/stomp/d1/extcs/ext1/1/k1.js'),
			'/stomp/d1/extcs/ext1/1/k1.js?source',
		);
		assert.equal(mod.SHARED, 'shared');
	} finally {
		cleanup();
	}
});

test('server extensions contentScripts: documentToken and documentShell', async () => {
	const restoreIDB = installFakeIndexedDB();
	const { mod, cleanup } = await loadModule(
		'src/server/extensions/contentScripts.ts',
		'contentScriptsShell',
	);
	try {
		const t1 = await mod.documentToken('ext1', 'client-a');
		const t2 = await mod.documentToken('ext1', 'client-a');
		const t3 = await mod.documentToken('ext1', 'client-b');
		assert.equal(t1.length, 36);
		assert.equal(/^[0-9a-f]{36}$/.test(t1), true);
		assert.equal(t1, t2);
		assert.notEqual(t1, t3);

		const deps = {
			runtime: '/stomp/ext-runtime.js',
			rewriteCSS: (css) => `/*rw*/${css}`,
			access: '$s$j',
		};

		// No extensions and non-store URL -> null
		assert.equal(
			await mod.documentShell(
				{ any: false },
				{
					url: 'https://example.test/',
					client: 'client-a',
					top: true,
					directory: '/stomp/d1/',
				},
				deps,
			),
			null,
		);

		const extId = 'a'.repeat(32);
		const loaded = {
			record: {
				id: extId,
				generation: 3,
				enabled: true,
				manifest: { name: 'Demo <1>' },
			},
		};
		const entry = {
			key: 'e0',
			runAt: 'document_start',
			world: 'ISOLATED',
			allFrames: false,
			matches: ['https://example.test/*'],
			excludeMatches: [],
			includeGlobs: [],
			excludeGlobs: [],
			js: ['cs.js'],
			css: ['cs.css'],
		};
		const registry = {
			any: true,
			ready: async () => {},
			enabled: () => [loaded],
			entriesOf: () => [entry],
			reaches: () => false,
			siteGranted: () => false,
			tabOfClient: () => 1,
			source: async () => 'body { color: red; }',
			localizeCSS: (_l, css) => css,
			shipped: (l) => ({ id: l.record.id, name: l.record.manifest.name }),
		};

		// Non-http(s) URL -> null
		assert.equal(
			await mod.documentShell(
				registry,
				{
					url: 'about:blank',
					client: 'client-a',
					top: true,
					directory: '/stomp/d1/',
				},
				deps,
			),
			null,
		);

		// Subframe when entry.allFrames is false -> null
		assert.equal(
			await mod.documentShell(
				registry,
				{
					url: 'https://example.test/sub',
					client: 'client-a',
					top: false,
					directory: '/stomp/d1/',
				},
				deps,
			),
			null,
		);

		// Matching top frame -> shell with escaped JSON, rewritten CSS, token, and blocked flag
		const shell = await mod.documentShell(
			registry,
			{
				url: 'https://example.test/page',
				client: 'client-a',
				top: true,
				directory: '/stomp/d1/',
			},
			deps,
		);
		assert.ok(shell);
		assert.equal(shell.parts.runtime, '/stomp/ext-runtime.js');
		assert.equal(shell.parts.routes.length, 1);
		assert.equal(shell.parts.json.includes('\\u003c1>'), true);
		const parsed = JSON.parse(shell.parts.json);
		assert.equal(parsed.content[0].blocked, true);
		assert.equal(
			parsed.content[0].entries[0].css,
			'/*rw*/body { color: red; }',
		);
		assert.equal(
			parsed.tokens[extId],
			await mod.documentToken(extId, 'client-a'),
		);
		assert.equal(
			shell
				.head(' defer', ' nonce="n"')
				.includes('src="/stomp/ext-runtime.js"'),
			true,
		);
	} finally {
		cleanup();
		restoreIDB();
	}
});
