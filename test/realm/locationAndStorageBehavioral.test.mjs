import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadEnv() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w354-beh-'));
	const out = path.join(dir, 'env.mjs');
	await build({
		entryPoints: ['src/realm/environment.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const env = await import(pathToFileURL(out).href);
	return {
		env,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('VirtualLocation getters, setters, assign, replace, reload, and toURL copy', async () => {
	const { env, cleanup } = await loadEnv();
	try {
		const navs = [];
		const loc = new env.VirtualLocation(
			new URL('https://app.example:8443/start?a=1#top'),
			(url, replace) => navs.push([url, replace]),
		);

		assert.equal(loc.origin, 'https://app.example:8443');
		assert.equal(loc.protocol, 'https:');
		assert.equal(loc.host, 'app.example:8443');
		assert.equal(loc.hostname, 'app.example');
		assert.equal(loc.port, '8443');
		assert.equal(loc.pathname, '/start');
		assert.equal(loc.search, '?a=1');
		assert.equal(loc.hash, '#top');

		loc.pathname = '/next';
		loc.search = '?b=2';
		loc.hash = '#end';
		assert.equal(loc.toString(), 'https://app.example:8443/next?b=2#end');

		loc.assign('/assigned');
		loc.replace('/replaced');
		loc.reload();
		assert.deepEqual(navs.slice(-3), [
			['https://app.example:8443/assigned', false],
			['https://app.example:8443/replaced', true],
			['https://app.example:8443/replaced', true],
		]);

		const snap = loc.toURL();
		snap.pathname = '/mutated';
		assert.equal(loc.pathname, '/replaced');

		assert.throws(() => loc.assign('http://[::1'), TypeError);
	} finally {
		await cleanup();
	}
});

test('VirtualStorage CRUD, key bounds, and null-proto snapshot with __proto__', async () => {
	const { env, cleanup } = await loadEnv();
	try {
		const st = new env.VirtualStorage();
		assert.equal(st.length, 0);
		assert.equal(st.getItem('missing'), null);
		assert.equal(st.key(0), null);

		st.setItem('a', '1');
		st.setItem('__proto__', 'safe');
		assert.equal(st.length, 2);
		assert.equal(st.getItem('a'), '1');
		assert.equal(st.getItem('__proto__'), 'safe');
		assert.equal(st.key(-1), null);
		assert.equal(st.key(2), null);
		assert.equal(st.key(Number.NaN), null);
		assert.equal(st.key(0.9), 'a');

		const snap = st.snapshot();
		assert.equal(Object.getPrototypeOf(snap), null);
		assert.equal(snap['__proto__'], 'safe');

		st.removeItem('a');
		assert.equal(st.length, 1);
		st.clear();
		assert.equal(st.length, 0);
	} finally {
		await cleanup();
	}
});

test('parseCSPHeader normalizes directives and resists __proto__ pollution', async () => {
	const { env, cleanup } = await loadEnv();
	try {
		const parsed = env.parseCSPHeader(
			"  Default-Src 'self' https:;  __proto__ evil; default-src 'none'; script-src 'self'  ",
		);
		assert.equal(Object.getPrototypeOf(parsed), null);
		assert.deepEqual(parsed['default-src'], ["'self'", 'https:']);
		assert.deepEqual(parsed['script-src'], ["'self'"]);
		assert.deepEqual(parsed['__proto__'], ['evil']);
		assert.deepEqual(env.parseCSPHeader('   '), Object.create(null));
	} finally {
		await cleanup();
	}
});
