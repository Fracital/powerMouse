import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadCalledModule() {
	const outDir = join(
		tmpdir(),
		`stomp-called-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'called.mjs');
	await esbuild.build({
		entryPoints: ['src/server/called.ts'],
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

const TOKEN_A = 'a'.repeat(32);
const TOKEN_B = 'b'.repeat(32);
const TOKEN_C = 'c'.repeat(32);
const TOKEN_D = 'd'.repeat(32);

test('server called: allowCallToken, isCallPage, callPageResponse, callable, and callHold', async () => {
	const prevSelf = globalThis.self;
	globalThis.self = {
		location: new URL('https://proxy.test/sw.js'),
	};
	const { mod, cleanup } = await loadCalledModule();
	try {
		const dialingConfig = {
			scope: '/stomp/',
			directory: '/stomp/dir1/',
			dialing: true,
			assets: { callPage: 'call.html' },
			frameAncestors: ['https://host.example', 'invalid-not-origin'],
		};
		const plainConfig = {
			scope: '/plain/',
			directory: '/plain/dir2/',
			dialing: false,
			assets: { callPage: 'call.html' },
		};
		mod.useDialers(() => [
			{ directory: dialingConfig.directory, config: dialingConfig },
			{ directory: plainConfig.directory, config: plainConfig },
		]);

		assert.equal(mod.isCallPagePath('/stomp/call.html'), true);
		assert.equal(mod.isCallPagePath('/plain/call.html'), false);
		assert.equal(mod.isCallPage('https://proxy.test/stomp/call.html?12'), true);
		assert.equal(
			mod.isCallPage('https://proxy.test/stomp/call.html?abc'),
			false,
		);
		assert.equal(mod.isCallPage('https://other.test/stomp/call.html'), false);

		assert.equal(mod.callPageResponse('/plain/call.html'), null);
		const page = mod.callPageResponse('/stomp/call.html');
		assert.ok(page);
		assert.equal(page.headers.get('origin-agent-cluster'), '?1');
		assert.equal(
			page.headers.get('cross-origin-embedder-policy'),
			'require-corp',
		);
		assert.equal(
			page.headers.get('cross-origin-resource-policy'),
			'cross-origin',
		);
		assert.equal(page.headers.get('cache-control'), 'no-store');
		const html = await page.text();
		assert.ok(html.includes('https://host.example'));

		assert.equal(
			mod.allowCallToken(
				'short',
				'https://proxy.test/stomp/dir1/r',
				'/stomp/dir1/',
			),
			false,
		);
		assert.equal(
			mod.allowCallToken(
				'Z'.repeat(32),
				'https://proxy.test/stomp/dir1/r',
				'/stomp/dir1/',
			),
			false,
		);
		assert.equal(
			mod.allowCallToken(TOKEN_A, 'not-a-url', '/stomp/dir1/'),
			false,
		);
		assert.equal(
			mod.allowCallToken(
				TOKEN_A,
				'https://proxy.test/stomp/dir1/page#frag',
				'/stomp/dir1/',
			),
			true,
		);
		assert.equal(
			mod.allowCallToken(
				TOKEN_A,
				'https://proxy.test/stomp/dir1/page',
				'/stomp/dir1/',
			),
			false,
		);

		assert.equal(
			mod.callable('https://proxy.test/stomp/dir1/page', () => ({
				directory: '/stomp/dir1/',
				config: dialingConfig,
			})),
			true,
		);
		assert.equal(
			mod.callable('https://proxy.test/plain/dir2/page', () => ({
				directory: '/plain/dir2/',
				config: plainConfig,
			})),
			false,
		);
		assert.equal(
			mod.callable('not-a-url', () => ({
				directory: '/stomp/dir1/',
				config: dialingConfig,
			})),
			false,
		);

		// callHold: answers 204 when aborted; ignores malformed hold queries
		const abort = new AbortController();
		const holdReq = new Request(
			'https://proxy.test/stomp/call.html?hold=abc-123',
			{ method: 'GET', signal: abort.signal },
		);
		Object.defineProperty(holdReq, 'destination', { value: 'image' });
		let holdPromise;
		assert.equal(
			mod.callPage(
				{
					request: holdReq,
					respondWith: (p) => {
						holdPromise = p;
					},
				},
				'/stomp/call.html',
			),
			true,
		);
		abort.abort();
		const holdRes = await holdPromise;
		assert.equal(holdRes.status, 204);
		assert.equal(holdRes.headers.get('cache-control'), 'no-store');
	} finally {
		globalThis.self = prevSelf;
		cleanup();
	}
});

test('server called: calledEvent and answerOf redirect chain, pool move, and media resource header', async () => {
	const prevSelf = globalThis.self;
	const prevClients = globalThis.clients;
	globalThis.self = {
		location: new URL('https://proxy.test/sw.js'),
	};
	globalThis.clients = {
		get: async (id) => ({
			id,
			type: 'window',
			frameType: 'nested',
			url: 'https://proxy.test/stomp/call.html',
		}),
	};
	const { mod, cleanup } = await loadCalledModule();
	try {
		mod.useDialers(() => [
			{
				directory: '/stomp/dir1/',
				config: {
					scope: '/stomp/',
					directory: '/stomp/dir1/',
					dialing: true,
					assets: { callPage: 'call.html' },
				},
			},
		]);

		const routes = new Map([
			['https://proxy.test/stomp/dir1/start', 'https://site.example/start'],
			['https://proxy.test/stomp/dir1/next', 'https://site.example/next'],
			['https://proxy.test/stomp/dir1/img', 'https://site.example/pic.png'],
			['https://proxy.test/stomp/dir1/move', 'https://site.example/move'],
		]);
		const realUrl = (u) => routes.get(u) ?? null;
		const realOrigin = (u) => {
			const r = realUrl(u);
			return r ? new URL(r).origin : null;
		};
		const dirOf = () => '/stomp/dir1/';

		// 1) same-origin redirect chain reuses token, then final answer sets x-stomp-called-url
		assert.equal(
			mod.allowCallToken(
				TOKEN_B,
				'https://proxy.test/stomp/dir1/start',
				'/stomp/dir1/',
			),
			true,
		);
		const req1 = new Request('https://proxy.test/stomp/dir1/start', {
			headers: {
				'x-stomp-call': 'navigate',
				'x-stomp-call-token': TOKEN_B,
				'x-stomp-call-policy': 'same-origin',
			},
		});
		assert.equal(mod.isCall(req1), true);
		const ev1 = await mod.calledEvent(
			{
				request: req1,
				clientId: 'client-chain',
				respondWith: () => {},
			},
			realOrigin,
			dirOf,
			realUrl,
		);
		assert.ok(ev1);
		assert.equal(mod.callingClient('client-chain'), true);
		assert.equal(ev1.request.mode, 'navigate');
		assert.equal(ev1.request.destination, 'iframe');
		assert.equal(ev1.request.referrerPolicy, 'same-origin');
		assert.equal(ev1.request.headers.get('x-stomp-call'), null);
		assert.equal(ev1.request.headers.get('x-stomp-call-token'), null);
		assert.equal(ev1.request.headers.get('x-stomp-call-policy'), null);
		ev1.respondWith(
			new Response(null, {
				status: 302,
				headers: { location: '/stomp/dir1/next' },
			}),
		);
		const redirAns = await mod.answerOf(ev1, realUrl);
		assert.equal(redirAns.status, 302);
		assert.equal(mod.callingClient('client-chain'), true);

		const req2 = new Request('https://proxy.test/stomp/dir1/next', {
			headers: {
				'x-stomp-call': 'navigate',
				'x-stomp-call-token': TOKEN_B,
			},
		});
		const ev2 = await mod.calledEvent(
			{
				request: req2,
				clientId: 'client-chain',
				respondWith: () => {},
			},
			realOrigin,
			dirOf,
			realUrl,
		);
		assert.ok(ev2);
		ev2.respondWith(
			new Response('<h1>hi</h1>', {
				status: 200,
				headers: {
					'content-type': 'text/html',
					'x-stomp-called-resource': 'https://evil.example/spoof',
				},
			}),
		);
		const finalAns = await mod.answerOf(ev2, realUrl);
		assert.equal(finalAns.status, 200);
		assert.equal(
			finalAns.headers.get('x-stomp-called-url'),
			'https://site.example/next',
		);
		assert.equal(finalAns.headers.get('x-stomp-called-resource'), null);
		assert.equal(mod.calledClient('client-chain'), true);
		assert.equal(mod.callingClient('client-chain'), false);

		// 2) cross-origin pool redirect yields 204 with x-stomp-call-moved
		assert.equal(
			mod.allowCallToken(
				TOKEN_C,
				'https://proxy.test/stomp/dir1/move',
				'/stomp/dir1/',
			),
			true,
		);
		const evMove = await mod.calledEvent(
			{
				request: new Request('https://proxy.test/stomp/dir1/move', {
					headers: {
						'x-stomp-call': 'navigate',
						'x-stomp-call-token': TOKEN_C,
					},
				}),
				clientId: 'client-move',
				respondWith: () => {},
			},
			realOrigin,
			dirOf,
			realUrl,
		);
		assert.ok(evMove);
		evMove.respondWith(
			new Response(null, {
				status: 307,
				headers: { location: 'https://slot2.test/stomp/dir1/other' },
			}),
		);
		const movedAns = await mod.answerOf(
			evMove,
			realUrl,
			(origin) => origin === 'https://slot2.test',
		);
		assert.equal(movedAns.status, 204);
		assert.equal(
			movedAns.headers.get('x-stomp-call-moved'),
			'https://slot2.test/stomp/dir1/other',
		);

		// 3) GET image response attaches x-stomp-called-resource
		assert.equal(
			mod.allowCallToken(
				TOKEN_D,
				'https://proxy.test/stomp/dir1/img',
				'/stomp/dir1/',
			),
			true,
		);
		const evImg = await mod.calledEvent(
			{
				request: new Request('https://proxy.test/stomp/dir1/img', {
					headers: {
						'x-stomp-call': 'navigate',
						'x-stomp-call-token': TOKEN_D,
					},
				}),
				clientId: 'client-img',
				respondWith: () => {},
			},
			realOrigin,
			dirOf,
			realUrl,
		);
		assert.ok(evImg);
		evImg.respondWith(
			new Response(new Uint8Array([1, 2, 3]), {
				status: 200,
				headers: { 'content-type': 'image/png' },
			}),
		);
		const imgAns = await mod.answerOf(
			evImg,
			realUrl,
			() => false,
			(_routed, real) => `https://proxy.test/bin/${encodeURIComponent(real)}`,
		);
		assert.equal(imgAns.status, 200);
		assert.equal(
			imgAns.headers.get('x-stomp-called-resource'),
			'https://proxy.test/bin/https%3A%2F%2Fsite.example%2Fpic.png',
		);
	} finally {
		globalThis.self = prevSelf;
		globalThis.clients = prevClients;
		cleanup();
	}
});
