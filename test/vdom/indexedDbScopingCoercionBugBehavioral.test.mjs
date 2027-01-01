import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const esbuild = require('esbuild');
const rootDir = fileURLToPath(new URL('../..', import.meta.url));

async function loadIndexedDBModule() {
	const dir = mkdtempSync(join(tmpdir(), 'stomp-idb-scope-'));
	try {
		const out = join(dir, 'bundle.mjs');
		const proxyStub = join(dir, 'proxy.mjs');
		writeFileSync(proxyStub, `export default class ProxyModule {}\n`);
		const entry = join(dir, 'entry.mjs');
		writeFileSync(
			entry,
			`export { default as IndexedDBModule } from ${JSON.stringify(join(rootDir, 'src/inject/modules/IndexedDB.ts'))};\n`,
		);
		await esbuild.build({
			entryPoints: [entry],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: out,
			plugins: [
				{
					name: 'stubs',
					setup(build) {
						build.onResolve({ filter: /\.\/Proxy$/ }, () => ({
							path: proxyStub,
						}));
					},
				},
			],
		});
		return (await import(pathToFileURL(out).href)).IndexedDBModule;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test('IndexedDBModule coerces non-string DOMString args once, scopes them per origin, rejects Symbol, and passes 0-arg through', async () => {
	const IndexedDBModule = await loadIndexedDBModule();
	const calls = [];

	class FakeIDBFactory {
		open(name) {
			if (arguments.length === 0) throw new TypeError('1 argument required');
			calls.push(['open', name]);
			return name;
		}
		deleteDatabase(name) {
			if (arguments.length === 0) throw new TypeError('1 argument required');
			calls.push(['deleteDatabase', name]);
			return name;
		}
	}

	const proxyModule = {
		wrapFunction(target, wrapper) {
			return function (...args) {
				return wrapper(target, this, args);
			};
		},
	};
	class FakeIDBDatabase {
		get name() {
			return '';
		}
	}

	const client = {
		global: { IDBFactory: FakeIDBFactory, IDBDatabase: FakeIDBDatabase },
		nativeKey: 'site-a',
		firstPartyNativeKey: 'fp-a',
		getModule: () => proxyModule,
	};

	new IndexedDBModule(client).apply();
	const idb = new FakeIDBFactory();

	// string, number, null, and object (single toString coercion) are all scoped
	assert.equal(idb.open('mydb'), 'mydb@site-a');
	assert.equal(idb.open(123), '123@site-a');
	assert.equal(idb.open(null), 'null@site-a');
	let count = 0;
	assert.equal(
		idb.open({
			toString() {
				count++;
				return 'shared';
			},
		}),
		'shared@site-a',
	);
	assert.equal(count, 1);
	assert.equal(idb.deleteDatabase(123), '123@site-a');
	assert.equal(
		idb.deleteDatabase({ toString: () => 'shared' }),
		'shared@site-a',
	);

	// Symbol throws TypeError via ES262 ToString
	assert.throws(() => idb.open(Symbol('db')), TypeError);
	assert.throws(() => idb.deleteDatabase(Symbol('db')), TypeError);

	// 0-arg call delegates to native TypeError
	assert.throws(() => idb.open(), TypeError);
	assert.throws(() => idb.deleteDatabase(), TypeError);
});
