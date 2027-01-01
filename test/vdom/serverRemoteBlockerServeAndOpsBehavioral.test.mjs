import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { MessageChannel } from 'node:worker_threads';
import esbuild from 'esbuild';

async function loadRemoteBlocker() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { RemoteBlocker, serveBlocker } from './src/server/remoteBlocker.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { RemoteBlocker, serveBlocker } = await loadRemoteBlocker();

describe('serveBlocker and RemoteBlocker RPC operations', () => {
	test('serveBlocker ignores malformed calls and forwards socket, csp, classIds, and cosmetic memo', async () => {
		const { port1, port2 } = new MessageChannel();
		const seen = [];
		const engine = {
			ready: true,
			sdkShimsEnabled: true,
			settled(build, ms) {
				seen.push(['settled', build, ms]);
				return true;
			},
			decide() {
				return { block: false };
			},
			socket(url, source, type, firstParty) {
				seen.push(['socket', url, source, type, firstParty]);
				return true;
			},
			cosmeticResources(url) {
				if (url.includes('throw')) throw new Error('cosmetic boom');
				return {
					hide_selectors: ['.ad'],
					procedural_actions: [],
					exceptions: [],
					injected_script: 'window.__x = 1;',
					generichide: false,
				};
			},
			replaceOptions: { mode: 'replace', maxSlots: 2 },
			documentCsp(url, top, sealer) {
				seen.push(['csp', url, top, sealer]);
				return "img-src 'none'";
			},
			classIds(classes, ids, exceptions) {
				seen.push(['classIds', classes, ids, exceptions]);
				return ['.hit'];
			},
		};

		serveBlocker(port2, () => engine);
		const blocker = new RemoteBlocker();
		blocker.bind(port1);

		try {
			// Malformed messages are ignored without crashing hub port
			port1.postMessage(null);
			port1.postMessage({ blocker: 'bad', op: 'state', args: [] });
			port1.postMessage({ blocker: 99, op: 'state', args: 'not-array' });

			assert.equal(await blocker.settled(false, 99999), true);
			assert.equal(blocker.ready, true);
			assert.equal(
				await blocker.socket(
					'https://ws.test/',
					'https://page.test/',
					'webtransport',
					true,
				),
				true,
			);
			assert.equal(
				await blocker.socket(
					'wss://ws.test/',
					'https://page.test/',
					'other',
					false,
				),
				true,
			);

			let rewrites = 0;
			const c1 = await blocker.cosmetic('https://page.test/a', (s) => {
				rewrites++;
				return `/*rw*/${s}`;
			});
			const c2 = await blocker.cosmetic('https://page.test/b', (s) => {
				rewrites++;
				return `/*rw*/${s}`;
			});
			assert.equal(rewrites, 1);
			assert.equal(c1.script, c2.script);
			assert.equal(c1.mode, 'replace');
			assert.equal(c1.maxSlots, 2);

			// Engine error returns null cleanly
			assert.equal(
				await blocker.cosmetic('https://page.test/throw', (s) => s),
				null,
			);

			assert.equal(
				await blocker.documentCsp(
					'https://page.test/',
					'https://top.test/',
					'k1',
				),
				"img-src 'none'",
			);
			assert.deepEqual(await blocker.classIds(['ad'], ['banner'], []), [
				'.hit',
			]);

			assert.deepEqual(seen[0], ['settled', false, 10000]);
			assert.deepEqual(seen[1], [
				'socket',
				'https://ws.test/',
				'https://page.test/',
				'webtransport',
				true,
			]);
			assert.deepEqual(seen[2], [
				'socket',
				'wss://ws.test/',
				'https://page.test/',
				undefined,
				false,
			]);
		} finally {
			port1.close();
			port2.close();
		}
	});

	test('serveBlocker with missing engine returns null and classIds coerces non-array reply to []', async () => {
		const { port1, port2 } = new MessageChannel();
		serveBlocker(port2, () => undefined);
		const blocker = new RemoteBlocker();
		blocker.bind(port1);
		try {
			assert.equal(await blocker.settled(true, 100), false);
			assert.equal(blocker.ready, false);
			assert.equal(await blocker.documentCsp('https://a.test/', null), null);
			assert.deepEqual(await blocker.classIds(['a'], [], []), []);
		} finally {
			port1.close();
			port2.close();
		}
	});
});
