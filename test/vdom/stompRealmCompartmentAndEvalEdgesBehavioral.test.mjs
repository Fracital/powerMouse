import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import esbuild from 'esbuild';

async function loadStompRealm() {
	const entry = path.resolve('src/realm/StompRealm.ts');
	const res = await esbuild.build({
		stdin: {
			contents: `export { StompRealm, hashContent, normalizeRewriterResult, tryGetNodeVM } from ${JSON.stringify(entry)};`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = res.outputFiles[0].text;
	const b64 = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

describe('src/realm/StompRealm.ts helpers, console/storage hooks, and module imports', () => {
	it('normalizes rewriter results, hashes deterministically, and detects node:vm', async () => {
		const { hashContent, normalizeRewriterResult, tryGetNodeVM } =
			await loadStompRealm();

		assert.deepEqual(normalizeRewriterResult('1 + 1'), { code: '1 + 1' });
		const obj = { code: '2 + 2', prelowered: true };
		assert.equal(normalizeRewriterResult(obj), obj);

		const h1 = hashContent('alpha');
		const h2 = hashContent('alpha');
		const h3 = hashContent('beta');
		assert.equal(h1.length, 16);
		assert.equal(h1, h2);
		assert.notEqual(h1, h3);

		const vm = tryGetNodeVM();
		assert.ok(vm);
		assert.equal(typeof vm.createContext, 'function');
		assert.equal(typeof vm.Script, 'function');
	});

	it('forwards consoleHook, onLocalStorageChange, rewriter, and tracks cache stats in compartment mode', async () => {
		const { StompRealm } = await loadStompRealm();
		const consoleEvents = [];
		const storageEvents = [];
		let rewriteCalls = 0;

		const realm = new StompRealm({
			id: 'test-comp-edges',
			isolationMode: 'compartment',
			origin: 'https://example.test',
			consoleHook: (level, args) => {
				consoleEvents.push({ level, args });
			},
			onLocalStorageChange: (key, oldValue, newValue) => {
				storageEvents.push({ key, oldValue, newValue });
			},
			rewriter: (code) => {
				rewriteCalls += 1;
				return code.replace('__VAL__', '42');
			},
		});

		try {
			const first = realm.evaluate('__VAL__');
			const second = realm.evaluate('__VAL__');
			assert.equal(first, 42);
			assert.equal(second, 42);
			assert.equal(rewriteCalls, 1);

			realm.evaluate('console.warn("hi", 7);');
			assert.equal(consoleEvents.length, 1);
			assert.equal(consoleEvents[0].level, 'warn');
			assert.deepEqual(consoleEvents[0].args, ['hi', 7]);

			realm.evaluate(
				'localStorage.setItem("k", "v1"); localStorage.removeItem("k");',
			);
			assert.equal(storageEvents.length, 2);
			assert.deepEqual(storageEvents[0], {
				key: 'k',
				oldValue: null,
				newValue: 'v1',
			});
			assert.deepEqual(storageEvents[1], {
				key: 'k',
				oldValue: 'v1',
				newValue: null,
			});

			const stats = realm.stats();
			assert.equal(stats.id, 'test-comp-edges');
			assert.equal(stats.isolationMode, 'compartment');
			assert.equal(stats.disposed, false);
			assert.ok(stats.evaluations >= 4);
			assert.ok(stats.cacheHits >= 1);
			assert.ok(stats.cacheMisses >= 1);
		} finally {
			realm.dispose();
		}

		assert.equal(realm.stats().disposed, true);
		assert.throws(() => realm.evaluate('1'));
	});

	it('caches moduleLoader results across repeat importValue calls', async () => {
		const { StompRealm } = await loadStompRealm();
		let loadCount = 0;

		const realm = new StompRealm({
			id: 'test-module-loader',
			isolationMode: 'compartment',
			origin: 'https://example.test',
			moduleLoader: (specifier) => {
				loadCount += 1;
				if (specifier === 'mod:obj') {
					return { answer: 99 };
				}
				return 'export const greeting = "hello";';
			},
		});

		try {
			const a = await realm.importValue('mod:obj', 'answer');
			const b = await realm.importValue('mod:obj', 'answer');
			assert.equal(a, 99);
			assert.equal(b, 99);
			assert.equal(loadCount, 1);

			const g = await realm.importValue('mod:src', 'greeting');
			assert.equal(g, 'hello');
			assert.equal(loadCount, 2);
			assert.equal(realm.stats().imports, 3);
		} finally {
			realm.dispose();
		}
	});
});
