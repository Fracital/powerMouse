import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadCookiesModule() {
	const outDir = join(
		tmpdir(),
		`stomp-cookies-jar-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'cookies.mjs');
	await esbuild.build({
		entryPoints: ['src/server/Cookies.ts'],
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

function makeMemoryJarDB() {
	const rows = new Map();
	return {
		rows,
		async getAllFromIndex(_store, index, key) {
			const out = [];
			for (const row of rows.values()) {
				if (row[index] === key) out.push(row);
			}
			return out;
		},
		async getAll() {
			return [...rows.values()];
		},
		async getAllKeys() {
			return [...rows.keys()];
		},
		async get(_store, key) {
			return rows.get(key);
		},
		async put(_store, value) {
			rows.set(value.id, value);
			return value.id;
		},
		async delete(_store, key) {
			rows.delete(key);
		},
		async clear() {
			rows.clear();
		},
	};
}

const suffix = (host) => {
	const parts = host.split('.');
	return parts.length >= 1 ? parts[parts.length - 1] : null;
};

test('server Cookies: Cookies jar set/get/HttpOnly protection, forScript, and registerCookies routes', async () => {
	const { mod, cleanup } = await loadCookiesModule();
	try {
		const db = makeMemoryJarDB();
		const jar = new mod.default(db, suffix);
		const url = 'https://app.example.com/path/page';

		await jar.set(
			['sid=secret; Path=/; HttpOnly; Secure', 'theme=dark; Path=/'],
			url,
			'http',
		);

		const all = await jar.get(url);
		assert.equal(all.length, 2);
		assert.match(all.header(), /sid=secret/);
		assert.match(all.header(), /theme=dark/);

		// forScript strips HttpOnly cookies
		const visible = mod.forScript([...all]);
		assert.deepEqual(
			visible.map((c) => c.name),
			['theme'],
		);

		// script cannot overwrite an HttpOnly cookie
		await jar.set('sid=tampered; Path=/', url, 'script');
		assert.match((await jar.get(url)).header(), /sid=secret/);

		// Max-Age=0 deletes cookie
		await jar.set('theme=light; Path=/; Max-Age=0', url, 'script');
		assert.deepEqual(
			[...(await jar.get(url))].map((c) => c.name),
			['sid'],
		);

		// registerCookies routes
		const routes = new Map();
		mod.registerCookies({ routes }, jar);
		assert.equal(routes.size, 3);
		const find = (p) => {
			for (const [re, fn] of routes) if (re.test(p)) return fn;
			return null;
		};

		const setRes = await find('/cookies/set')(
			new Request('https://proxy.test/cookies/set', {
				method: 'POST',
				body: JSON.stringify([
					'ui=compact; Path=/',
					url,
					'script',
					null,
					'receipt',
				]),
			}),
			new URL('https://proxy.test/cookies/set'),
			{},
		);
		assert.equal(setRes.status, 200);
		const setBody = await setRes.json();
		assert.equal(typeof setBody.receipt, 'string');
		assert.equal(setBody.outcomes.length, 1);

		const getRes = await find('/cookies/get')(
			new Request('https://proxy.test/cookies/get', {
				method: 'POST',
				body: JSON.stringify([url, {}]),
			}),
			new URL('https://proxy.test/cookies/get'),
			{},
		);
		assert.equal(getRes.status, 200);
		const getBody = await getRes.json();
		// /cookies/get hides HttpOnly 'sid' and returns script-visible 'ui'
		assert.deepEqual(
			getBody.map((c) => c.name),
			['ui'],
		);
	} finally {
		cleanup();
	}
});
