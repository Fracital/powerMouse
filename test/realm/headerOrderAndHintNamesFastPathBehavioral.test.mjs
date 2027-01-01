import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadModules() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w1028-beh-'));
	const hoOut = path.join(dir, 'headerOrder.mjs');
	const hnOut = path.join(dir, 'hintNames.mjs');
	await Promise.all([
		build({
			entryPoints: ['src/server/headerOrder.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: hoOut,
			logLevel: 'silent',
		}),
		build({
			entryPoints: ['src/server/hintNames.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: hnOut,
			logLevel: 'silent',
		}),
	]);
	const [ho, hn] = await Promise.all([
		import(pathToFileURL(hoOut).href),
		import(pathToFileURL(hnOut).href),
	]);
	return { dir, ho, hn };
}

test('chromeOrderedHeaders preserves exact Chrome casing and order across request shapes', async () => {
	const { dir, ho } = await loadModules();
	try {
		const nav = ho.chromeOrderedHeaders(
			new Headers({
				'user-agent': 'UA',
				accept: 'text/html',
				'sec-ch-ua': '"Chromium";v="157"',
				'x-custom-token': 'abc',
			}),
			{
				navigation: true,
				destination: 'document',
				mode: 'navigate',
				method: 'GET',
			},
		);
		const navNames = nav.map(([k]) => k);
		assert.ok(navNames.includes('sec-ch-ua'));
		assert.ok(navNames.includes('User-Agent'));
		assert.ok(navNames.includes('Accept'));
		assert.ok(navNames.includes('X-Custom-Token'));
		assert.ok(navNames.includes('Accept-Encoding'));
		assert.ok(navNames.includes('priority'));
		assert.equal(nav.find(([k]) => k === 'priority')?.[1], 'u=0, i');
		assert.ok(navNames.indexOf('sec-ch-ua') < navNames.indexOf('User-Agent'));

		const preflight = ho.chromeOrderedHeaders(
			new Headers({
				origin: 'https://a.example',
				'access-control-request-method': 'POST',
			}),
			{
				navigation: false,
				destination: 'empty',
				mode: 'cors',
				method: 'OPTIONS',
				preflight: true,
			},
		);
		const pfNames = preflight.map(([k]) => k);
		assert.equal(pfNames[0], 'Access-Control-Request-Method');
		assert.equal(pfNames[1], 'Origin');
		assert.ok(pfNames.includes('Accept-Encoding'));
		assert.ok(pfNames.includes('priority'));
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test('parseAcceptCH handles casing, invalid tokens, and bounded FIFO eviction', async () => {
	const { dir, hn } = await loadModules();
	try {
		assert.deepEqual(hn.parseAcceptCH('sec-ch-ua-model, DPR, unknown-hint'), [
			'sec-ch-ua-model',
			'dpr',
		]);
		assert.deepEqual(hn.parseAcceptCH('Sec-CH-UA-Arch, Save-Data'), [
			'sec-ch-ua-arch',
			'save-data',
		]);
		assert.equal(hn.parseAcceptCH('invalid token!'), null);
		const mutated = hn.parseAcceptCH('dpr');
		mutated.push('mutated');
		assert.deepEqual(hn.parseAcceptCH('dpr'), ['dpr']);

		// Drive past ACCEPT_CH_CACHE_MAX (64) to exercise 1/8 FIFO batch eviction.
		for (let i = 0; i < 80; i++) {
			assert.deepEqual(hn.parseAcceptCH(`dpr, custom-${i}`), ['dpr']);
		}
		assert.deepEqual(hn.parseAcceptCH('dpr, custom-0'), ['dpr']);
		assert.deepEqual(hn.parseAcceptCH('dpr, custom-79'), ['dpr']);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
