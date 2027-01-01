import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadCookieStoreMethods() {
	const out = await esbuild.build({
		entryPoints: [path.resolve('src/inject/cookieStoreMethods.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = out.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`
	);
}

function makeStore({
	host = 'sub.example.test',
	refused = null,
	refuseURL = () => null,
	crossSite = false,
	jar = [],
} = {}) {
	const writes = [];
	const api = {
		writes,
		methods: null,
		item: null,
		deletedItem: null,
	};
	return loadCookieStoreMethods().then(({ cookieStoreMethods }) => {
		const built = cookieStoreMethods({
			global: globalThis,
			base: () => `https://${host}/app/`,
			refuseURL,
			host: () => host,
			jar: async () => jar,
			store: async (write) => {
				writes.push(write);
			},
			refused: () => refused,
			crossSite: () => crossSite,
			look: async () => {},
		});
		api.methods = built.methods;
		api.item = built.item;
		api.deletedItem = built.deletedItem;
		return api;
	});
}

test('cookieStoreMethods.set enforces argument, expiry, domain, path, and UTF-8 size checks', async () => {
	const store = await makeStore();

	await assert.rejects(() => store.methods.set([]), /1 argument required/);
	await assert.rejects(
		() => store.methods.set(['only-name']),
		/not of type 'CookieInit'/,
	);
	await assert.rejects(
		() => store.methods.set([{ name: 'a', value: '1', expires: NaN }]),
		/non-finite/,
	);
	await assert.rejects(
		() => store.methods.set([{ name: 'a', value: '1', expires: Infinity }]),
		/non-finite/,
	);
	await assert.rejects(
		() => store.methods.set([{ value: '1' }]),
		/Required member is undefined/,
	);
	await assert.rejects(
		() => store.methods.set([{ name: 'a' }]),
		/Required member is undefined/,
	);
	await assert.rejects(
		() => store.methods.set([{ name: 'a', value: '1', sameSite: 'invalid' }]),
		/not a valid enum value/,
	);
	await assert.rejects(
		() => store.methods.set([{ name: '', value: 'x=y' }]),
		/cannot contain '=' if the name is empty/,
	);
	await assert.rejects(
		() =>
			store.methods.set([{ name: 'a', value: '1', domain: '.example.test' }]),
		/cannot start with "\."/,
	);
	await assert.rejects(
		() => store.methods.set([{ name: 'a', value: '1', domain: 'other.test' }]),
		/must domain-match current host/,
	);
	await assert.rejects(
		() => store.methods.set([{ name: 'a', value: '1', path: 'relative' }]),
		/must start with "\/"/,
	);
	// 2049 2-byte UTF-8 chars = 4098 bytes > 4096.
	await assert.rejects(
		() => store.methods.set([{ name: 'a', value: '\u00e9'.repeat(2049) }]),
		/malformed/,
	);
	await assert.rejects(
		() =>
			store.methods.set([
				{ name: 'a', value: '1', path: '/' + 'p'.repeat(1025) },
			]),
		/malformed/,
	);

	// Trim OWS on name/value and normalize trailing slash on path.
	await store.methods.set([
		{
			name: ' \tfoo\t ',
			value: '  bar  ',
			domain: 'example.test',
			path: '/dir',
			sameSite: 'lax',
		},
	]);
	assert.deepEqual(store.writes[0], {
		name: 'foo',
		value: 'bar',
		domain: 'example.test',
		expires: null,
		partitioned: false,
		path: '/dir/',
		sameSite: 'lax',
	});
});

test('cookieStoreMethods.delete, item, and deletedItem handle domain/path normalization and IP cookies', async () => {
	const store = await makeStore();

	await assert.rejects(() => store.methods.delete([]), /1 argument required/);
	await assert.rejects(
		() => store.methods.delete([{}]),
		/CookieStoreDeleteOptions/,
	);
	await assert.rejects(
		() => store.methods.delete([{ name: 'k', domain: '.example.test' }]),
		/cannot start with "\."/,
	);
	await assert.rejects(
		() => store.methods.delete([{ name: 'k', domain: 'other.test' }]),
		/must domain-match current host/,
	);

	await store.methods.delete(['short']);
	await store.methods.delete([
		{ name: 'opt', domain: 'example.test', path: '/sub', partitioned: true },
	]);
	assert.deepEqual(store.writes[0], {
		name: 'short',
		value: '',
		domain: null,
		path: '/',
		sameSite: 'strict',
		partitioned: false,
		expires: 0,
	});
	assert.deepEqual(store.writes[1], {
		name: 'opt',
		value: '',
		domain: 'example.test',
		path: '/sub/',
		sameSite: 'strict',
		partitioned: true,
		expires: 0,
	});

	const ipItem = store.item({
		name: 'ip',
		value: 'v',
		domain: '127.0.0.1',
		hostOnly: false,
		path: '/',
		secure: true,
		sameSite: 'lax',
		expires: 1000,
		partitioned: false,
	});
	assert.equal(ipItem.domain, null);
	assert.equal(ipItem.expires, 1000);

	const delDefault = store.deletedItem({
		name: 'd1',
		value: 'secret',
		domain: 'example.test',
		hostOnly: false,
		path: '/',
		secure: true,
		sameSite: 'lax',
		sameSiteDefault: true,
		partitioned: false,
	});
	assert.equal('sameSite' in delDefault, false);
	assert.equal('value' in delDefault, false);
	assert.equal(delDefault.domain, 'example.test');

	const delExplicit = store.deletedItem({
		name: 'd2',
		value: 'secret',
		domain: '127.0.0.1',
		hostOnly: false,
		path: '/',
		secure: true,
		sameSite: 'none',
		sameSiteDefault: false,
		partitioned: true,
	});
	assert.equal(delExplicit.sameSite, 'none');
	assert.equal(delExplicit.domain, null);
	assert.equal(delExplicit.partitioned, true);
});
