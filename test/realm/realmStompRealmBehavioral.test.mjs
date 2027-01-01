import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..', '..');

function loadStompRealm() {
	const res = esbuild.buildSync({
		entryPoints: [path.join(ROOT, 'src/realm/StompRealm.ts')],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
	});
	const mod = { exports: {} };
	const fn = new Function(
		'exports',
		'require',
		'module',
		res.outputFiles[0].text,
	);
	fn(mod.exports, require, mod);
	return mod.exports;
}

const api = loadStompRealm();

test('StompRealm helpers normalize rewriter output, hash content, and expose node:vm', () => {
	assert.deepEqual(api.normalizeRewriterResult('let x = 1;'), {
		code: 'let x = 1;',
	});
	assert.deepEqual(
		api.normalizeRewriterResult({ code: 'let y = 2;', map: null }),
		{ code: 'let y = 2;', map: null },
	);

	const h1 = api.hashContent('alpha');
	const h2 = api.hashContent('alpha');
	const h3 = api.hashContent('beta');
	assert.equal(typeof h1, 'string');
	assert.ok(h1.length > 0);
	assert.equal(h1, h2);
	assert.notEqual(h1, h3);

	const vm = api.tryGetNodeVM();
	assert.ok(vm && typeof vm.createContext === 'function');
});

test('StompRealm isolates globals across realms in vm and compartment modes', () => {
	const r1 = new api.StompRealm({
		origin: 'https://a.test',
		isolationMode: 'vm',
	});
	const r2 = new api.StompRealm({
		origin: 'https://b.test',
		isolationMode: 'compartment',
	});
	try {
		assert.equal(r1.evaluate('globalThis.secret = 42; globalThis.secret;'), 42);
		assert.equal(r2.evaluate('typeof globalThis.secret'), 'undefined');
		assert.equal(r2.evaluate('1 + 2 * 3'), 7);
		const stats = r1.stats();
		assert.equal(typeof stats, 'object');
		assert.ok(stats !== null);
		assert.equal(stats.evaluations, 1);
	} finally {
		r1.dispose();
		r2.dispose();
	}
});
