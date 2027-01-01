import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					parseHsts,
					ipLiteral,
					hstsURL,
					noteHsts,
					hstsUpgrades,
					forgetHstsOfSite,
				} from './src/server/hsts.ts';
				export { default as Router, json } from './src/server/Router.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('hsts parses directives, ignores IP literals, upgrades port 80, and forgets sites', async () => {
	const {
		parseHsts,
		ipLiteral,
		hstsURL,
		noteHsts,
		hstsUpgrades,
		forgetHstsOfSite,
	} = await loadModules();

	assert.deepEqual(parseHsts('max-age=31536000; includeSubDomains'), {
		maxAge: 31536000,
		includeSubDomains: true,
	});
	assert.deepEqual(parseHsts('MAX-AGE="999999999"; unknown=1'), {
		maxAge: 31536000,
		includeSubDomains: false,
	});
	assert.equal(parseHsts('max-age=1; max-age=2'), null);
	assert.equal(parseHsts('includeSubDomains'), null);
	assert.equal(parseHsts('max-age=abc'), null);

	assert.equal(ipLiteral('127.0.0.1'), true);
	assert.equal(ipLiteral('[::1]'), true);
	assert.equal(ipLiteral('example.com'), false);

	assert.equal(
		hstsURL(new URL('http://example.com:80/a')).href,
		'https://example.com/a',
	);
	assert.equal(
		hstsURL(new URL('ws://example.com:8080/ws')).href,
		'wss://example.com:8080/ws',
	);

	const p1 = 'https://top1.example same-site';
	const p2 = 'https://top2.example cross-site';
	await noteHsts(
		p1,
		new URL('https://pin.example/'),
		'max-age=3600; includeSubDomains',
	);
	await noteHsts(p2, new URL('https://other.example/'), 'max-age=3600');
	await noteHsts(p1, new URL('http://plain.example/'), 'max-age=3600');
	await noteHsts(p1, new URL('https://127.0.0.1/'), 'max-age=3600');

	assert.equal(await hstsUpgrades(p1, 'sub.pin.example'), true);
	assert.equal(await hstsUpgrades(p2, 'pin.example'), false);
	assert.equal(await hstsUpgrades(p1, 'plain.example'), false);
	assert.equal(await hstsUpgrades(p1, '127.0.0.1'), false);

	await forgetHstsOfSite('pin.example', (h) =>
		h.split('.').slice(-2).join('.'),
	);
	assert.equal(await hstsUpgrades(p1, 'sub.pin.example'), false);
	assert.equal(await hstsUpgrades(p2, 'other.example'), true);
});

test('Router dispatches literal buckets and returns JSON responses', async () => {
	const { Router, json } = await loadModules();
	const router = new Router('/stomp/abc/');
	router.routes.set(/^\/ping$/, () => json(200, { ok: true }));
	router.routes.set(/^\/undef$/, () => json(200, undefined));

	const pingRes = await router.route(
		new Request('https://proxy.example/stomp/abc/ping'),
		'/ping',
	);
	assert.equal(pingRes.status, 200);
	assert.deepEqual(await pingRes.json(), { ok: true });

	const undefRes = await router.route(
		new Request('https://proxy.example/stomp/abc/undef'),
		'/undef',
	);
	assert.equal(await undefRes.text(), 'null');

	const missingRes = await router.route(
		new Request('https://proxy.example/stomp/abc/missing'),
		'/missing',
	);
	assert.equal(missingRes.status, 404);
});
