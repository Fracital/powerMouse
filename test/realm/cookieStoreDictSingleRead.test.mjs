import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

async function loadModule() {
	const result = await build({
		entryPoints: ['src/realm/mdnIndexedDbAndWorkers.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('VirtualCookieStore reads each option dictionary property at most once', async () => {
	const { VirtualCookieStore } = await loadModule();
	const cookies = new Map();
	const jar = {
		list: () => Array.from(cookies.values()),
		setCookie: (header) => {
			const [pair] = header.split(';');
			const eq = pair.indexOf('=');
			const name = pair.slice(0, eq);
			const value = pair.slice(eq + 1);
			if (header.includes('Max-Age=0')) cookies.delete(name);
			else
				cookies.set(name, {
					name,
					value,
					domain: 'example.com',
					path: '/',
					secure: true,
					httpOnly: false,
					sameSite: 'Lax',
					expires: null,
					hostOnly: true,
				});
		},
	};
	const store = new VirtualCookieStore('https://example.com/', jar);

	const setCounts = {
		name: 0,
		value: 0,
		path: 0,
		domain: 0,
		expires: 0,
		sameSite: 0,
	};
	await store.set({
		get name() {
			setCounts.name++;
			return 'tok';
		},
		get value() {
			setCounts.value++;
			return '123';
		},
		get path() {
			setCounts.path++;
			return '/';
		},
		get domain() {
			setCounts.domain++;
			return 'example.com';
		},
		get expires() {
			setCounts.expires++;
			return Date.now() + 60_000;
		},
		get sameSite() {
			setCounts.sameSite++;
			return 'lax';
		},
	});
	assert.deepEqual(setCounts, {
		name: 1,
		value: 1,
		path: 1,
		domain: 1,
		expires: 1,
		sameSite: 1,
	});

	await store.set('other', '456');
	let getAllNameReads = 0;
	const found = await store.getAll({
		get name() {
			getAllNameReads++;
			return 'tok';
		},
	});
	assert.equal(getAllNameReads, 1);
	assert.equal(found.length, 1);

	let delNameReads = 0;
	await store.delete({
		get name() {
			delNameReads++;
			return 'tok';
		},
	});
	assert.equal(delNameReads, 1);
	assert.equal((await store.getAll('tok')).length, 0);
});
