import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tmpDir;
let mod;

before(async () => {
	tmpDir = mkdtempSync(join(tmpdir(), 'stomp-cookie-store-'));
	const out = join(tmpDir, 'cookieStoreMethods.mjs');
	await esbuild.build({
		entryPoints: ['src/inject/cookieStoreMethods.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'node20',
		outfile: out,
	});
	mod = await import(pathToFileURL(out).href);
});

after(() => {
	if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

function makeStore(options = {}) {
	const writes = [];
	const jar = options.jar ?? [];
	const crossSite = options.crossSite ?? false;
	const api = mod.cookieStoreMethods({
		global: globalThis,
		base: () => 'https://example.test/app/',
		refuseURL: () => null,
		host: () => 'example.test',
		jar: async () => jar,
		store: async (write) => {
			writes.push(write);
		},
		refused: () => null,
		crossSite: () => crossSite,
		look: async () => {},
	});
	return { api, writes };
}

it('cookieStoreMethods handles get/getAll and rejects empty options', async () => {
	const { api } = makeStore({
		jar: [
			{
				name: 'a',
				value: '1',
				domain: 'example.test',
				hostOnly: true,
				path: '/',
				secure: true,
				sameSite: 'lax',
				expires: null,
				partitioned: false,
			},
			{
				name: 'b',
				value: '2',
				domain: 'example.test',
				hostOnly: true,
				path: '/',
				secure: true,
				sameSite: 'none',
				expires: null,
				partitioned: true,
			},
		],
	});

	assert.equal((await api.methods.get(['a'])).value, '1');
	assert.equal(await api.methods.get(['missing']), null);
	assert.equal((await api.methods.getAll([])).length, 2);
	assert.equal((await api.methods.getAll([{ name: 'b' }])).length, 1);

	await assert.rejects(() => api.methods.get([]), TypeError);
	await assert.rejects(() => api.methods.get([{}]), TypeError);
});

it('cookieStoreMethods validates set() names, lone surrogates, __Host- prefix, and cross-site SameSite', async () => {
	const { api, writes } = makeStore({ crossSite: false });

	await api.methods.set(['session', 'v\ud800x']);
	assert.equal(writes.length, 1);
	assert.equal(writes[0].name, 'session');
	assert.equal(writes[0].value, 'v\ufffdx');

	await assert.rejects(
		() => api.methods.set([{ name: '', value: '' }]),
		TypeError,
	);
	await assert.rejects(
		() => api.methods.set([{ name: 'a=b', value: '1' }]),
		TypeError,
	);
	await assert.rejects(
		() =>
			api.methods.set([
				{ name: '__Host-tok', value: '1', domain: 'example.test' },
			]),
		TypeError,
	);
	await assert.rejects(
		() => api.methods.set([{ name: '__Host-tok', value: '1', path: '/sub' }]),
		TypeError,
	);

	// Cross-site context rejects Strict/Lax and allows SameSite=none.
	const cross = makeStore({ crossSite: true });
	await assert.rejects(
		() =>
			cross.api.methods.set([{ name: 's', value: '1', sameSite: 'strict' }]),
		TypeError,
	);
	await assert.rejects(
		() => cross.api.methods.set([{ name: 'l', value: '1', sameSite: 'lax' }]),
		TypeError,
	);
	await cross.api.methods.set([{ name: 'n', value: '1', sameSite: 'none' }]);
	assert.equal(cross.writes.length, 1);
	assert.equal(cross.writes[0].sameSite, 'none');
});
