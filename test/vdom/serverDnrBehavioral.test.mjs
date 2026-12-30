import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadDnrModule() {
	const outDir = join(tmpdir(), `stomp-dnr-test-${process.pid}-${Date.now()}`);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'dnr.mjs');
	await esbuild.build({
		entryPoints: ['src/server/dnr.ts'],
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

test('server dnr helpers: resourceTypeOf, hostPermissionMatches, webStoreRequest, headerLinesOf, splitHeaderLines', async () => {
	const { mod, cleanup } = await loadDnrModule();
	try {
		const base = {
			url: 'https://example.com/',
			method: 'GET',
			destination: '',
			navigation: false,
			topLevel: false,
			source: '',
		};
		assert.equal(
			mod.resourceTypeOf({ ...base, navigation: true, topLevel: true }),
			'main_frame',
		);
		assert.equal(
			mod.resourceTypeOf({ ...base, navigation: true, topLevel: false }),
			'sub_frame',
		);
		assert.equal(mod.resourceTypeOf({ ...base, ping: true }), 'ping');
		assert.equal(
			mod.resourceTypeOf({ ...base, destination: 'document' }),
			'main_frame',
		);
		assert.equal(
			mod.resourceTypeOf({ ...base, destination: 'fencedframe' }),
			'sub_frame',
		);
		assert.equal(
			mod.resourceTypeOf({ ...base, destination: 'audioworklet' }),
			'script',
		);
		assert.equal(
			mod.resourceTypeOf({ ...base, destination: 'xslt' }),
			'stylesheet',
		);
		assert.equal(
			mod.resourceTypeOf({ ...base, destination: 'image' }),
			'image',
		);
		assert.equal(mod.resourceTypeOf({ ...base, destination: 'font' }), 'font');
		assert.equal(
			mod.resourceTypeOf({ ...base, destination: 'track' }),
			'media',
		);
		assert.equal(
			mod.resourceTypeOf({ ...base, destination: 'embed' }),
			'object',
		);
		assert.equal(
			mod.resourceTypeOf({ ...base, destination: 'report' }),
			'csp_report',
		);
		assert.equal(
			mod.resourceTypeOf({ ...base, destination: 'webbundle' }),
			'webbundle',
		);
		assert.equal(
			mod.resourceTypeOf({ ...base, destination: 'websocket' }),
			'websocket',
		);
		assert.equal(
			mod.resourceTypeOf({ ...base, destination: 'webtransport' }),
			'webtransport',
		);
		assert.equal(
			mod.resourceTypeOf({ ...base, destination: '' }),
			'xmlhttprequest',
		);
		assert.equal(
			mod.resourceTypeOf({ ...base, destination: 'manifest' }),
			'other',
		);

		assert.equal(
			mod.hostPermissionMatches('<all_urls>', new URL('https://a.example/')),
			true,
		);
		assert.equal(
			mod.hostPermissionMatches('<all_urls>', new URL('data:text/plain,hi')),
			false,
		);
		assert.equal(
			mod.hostPermissionMatches(
				'https://*.example.com/*',
				new URL('https://sub.example.com/a'),
			),
			true,
		);
		assert.equal(
			mod.hostPermissionMatches(
				'https://*.example.com/*',
				new URL('https://example.com/a'),
			),
			true,
		);
		assert.equal(
			mod.hostPermissionMatches(
				'https://*.example.com/*',
				new URL('https://badexample.com/a'),
			),
			false,
		);
		assert.equal(
			mod.hostPermissionMatches(
				'*://api.example.com:8080/*',
				new URL('wss://api.example.com/ws'),
			),
			true,
		);
		assert.equal(
			mod.hostPermissionMatches(
				'http://api.example.com/*',
				new URL('https://api.example.com/'),
			),
			false,
		);
		assert.equal(
			mod.hostPermissionMatches('not-a-pattern', new URL('https://a.example/')),
			false,
		);

		assert.equal(
			mod.webStoreRequest(new URL('https://chromewebstore.google.com/detail')),
			true,
		);
		assert.equal(
			mod.webStoreRequest(new URL('https://chrome.google.com/webstore/detail')),
			true,
		);
		assert.equal(
			mod.webStoreRequest(new URL('https://chrome.google.com/other')),
			false,
		);

		const headers = new Headers({
			'content-type': 'text/html',
			'set-cookie': 'dropped=1',
		});
		const lines = mod.headerLinesOf(headers, [
			['Set-Cookie', 'a=1; Path=/'],
			['SET-COOKIE', 'b=2; HttpOnly'],
			['X-Ignored', 'nope'],
		]);
		assert.deepEqual(lines, [
			['content-type', 'text/html'],
			['set-cookie', 'a=1; Path=/'],
			['set-cookie', 'b=2; HttpOnly'],
		]);
		const split = mod.splitHeaderLines(lines);
		assert.equal(split.headers.get('content-type'), 'text/html');
		assert.deepEqual(split.cookies, [
			['set-cookie', 'a=1; Path=/'],
			['set-cookie', 'b=2; HttpOnly'],
		]);
	} finally {
		cleanup();
	}
});

test('DnrHost: install, block, header edits, socketBlocked, frame lifecycle, stats, bench, uninstall', async () => {
	const { mod, cleanup } = await loadDnrModule();
	try {
		const host = new mod.DnrHost();
		assert.equal(host.active, false);

		const warnings = await host.command({
			op: 'install',
			extension: {
				id: 'ext1',
				installTime: 100,
				rulesets: [
					{
						id: 'rules',
						enabled: true,
						rules: JSON.stringify([
							{
								id: 1,
								priority: 1,
								action: { type: 'block' },
								condition: {
									urlFilter: '||blocked.example/',
									resourceTypes: ['xmlhttprequest', 'websocket'],
								},
							},
							{
								id: 2,
								priority: 1,
								action: {
									type: 'modifyHeaders',
									requestHeaders: [
										{ header: 'x-added', operation: 'set', value: 'yes' },
									],
									responseHeaders: [
										{ header: 'x-resp', operation: 'set', value: 'ok' },
									],
								},
								condition: {
									urlFilter: '||headers.example/',
									resourceTypes: ['main_frame', 'xmlhttprequest'],
								},
							},
						]),
					},
				],
			},
		});
		assert.deepEqual(warnings, []);
		assert.equal(host.active, true);

		// block XHR and WebSocket
		const blocked = host.beforeRequest({
			url: 'https://blocked.example/api',
			method: 'GET',
			destination: '',
			navigation: false,
			topLevel: false,
			source: 'https://app.example/',
		});
		assert.equal(blocked?.outcome.type, 'block');
		assert.equal(
			host.socketBlocked('wss://blocked.example/ws', 'https://app.example/')
				?.type,
			'block',
		);
		assert.equal(
			host.socketBlocked('wss://allowed.example/ws', 'https://app.example/'),
			null,
		);

		// Web Store and foreign .invalid origins are hidden from extensions
		const hiddenStore = host.beforeRequest({
			url: 'https://chromewebstore.google.com/blocked.example/',
			method: 'GET',
			destination: '',
			navigation: false,
			topLevel: false,
			source: 'https://app.example/',
		});
		assert.equal(hiddenStore?.outcome.type, 'none');

		// modifyHeaders on main_frame + commit/placed/linked/forgetClient
		const nav = host.beforeRequest({
			url: 'https://headers.example/',
			method: 'GET',
			destination: 'document',
			navigation: true,
			topLevel: true,
			source: '',
			resultingClientId: 'main-1',
		});
		assert.ok(nav);
		const reqHeaders = new Headers();
		assert.equal(host.sendHeaders(nav.flow, reqHeaders), true);
		assert.equal(reqHeaders.get('x-added'), 'yes');
		const recv = host.receiveHeaders(nav.flow, [['content-type', 'text/html']]);
		assert.ok(recv.lines?.some(([k, v]) => k === 'x-resp' && v === 'ok'));

		host.committed(nav.flow, recv.lines);
		host.placed('main-1', 7);
		host.forgetClient('main-1');

		const stats = await host.command({ op: 'stats', reset: false });
		assert.equal(stats.extensions.length, 1);
		assert.equal(stats.requests >= 3, true);

		const bench = await host.command({
			op: 'bench',
			repeat: 2,
			requests: [
				{
					url: 'https://blocked.example/x',
					initiator: 'https://app.example',
					type: 'xmlhttprequest',
					method: 'GET',
					tabId: 1,
					topUrl: 'https://app.example/',
					frame: null,
					frameId: 0,
					parentFrameId: -1,
				},
			],
		});
		assert.equal(bench.requests, 1);
		assert.equal(bench.outcomes.block, 1);

		await assert.rejects(
			() => host.command({ op: 'call', id: 'ext1', method: 'noSuchMethod' }),
			/not a function/,
		);

		await host.command({ op: 'uninstall', id: 'ext1' });
		assert.equal(host.active, false);
	} finally {
		cleanup();
	}
});
