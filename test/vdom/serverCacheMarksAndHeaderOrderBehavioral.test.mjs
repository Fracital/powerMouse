import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const outDir = join(
		tmpdir(),
		`stomp-cachemarks-headerorder-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outCacheMarks = join(outDir, 'cacheMarks.mjs');
	const outBlink = join(outDir, 'blinkHeaderMap.mjs');
	const outOrder = join(outDir, 'headerOrder.mjs');
	await Promise.all([
		esbuild.build({
			entryPoints: ['src/server/cacheMarks.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outCacheMarks,
		}),
		esbuild.build({
			entryPoints: ['src/server/blinkHeaderMap.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outBlink,
		}),
		esbuild.build({
			entryPoints: ['src/server/headerOrder.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outOrder,
		}),
	]);
	const [cacheMarks, blink, order] = await Promise.all([
		import(pathToFileURL(outCacheMarks).href),
		import(pathToFileURL(outBlink).href),
		import(pathToFileURL(outOrder).href),
	]);
	return {
		cacheMarks,
		blink,
		order,
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('server cacheMarks, blinkHeaderMap, and headerOrder behavioral', async () => {
	const { cacheMarks, blink, order, cleanup } = await loadModules();
	try {
		// cacheMarks: secret validation, mark generation, controller scoping, renewal
		assert.equal(cacheMarks.cacheMarkOf('https://example.com'), '');
		const s1 = cacheMarks.newCacheSecret();
		assert.match(s1, /^[0-9a-f]{64}$/);
		cacheMarks.useCacheSecret('short');
		assert.equal(cacheMarks.cacheMarkOf('https://example.com'), '');
		cacheMarks.useCacheSecret(s1);

		const m1 = cacheMarks.cacheMarkOf('https://example.com');
		assert.equal(m1.length, 16);
		assert.match(m1, /^[A-Za-z0-9_-]{16}$/);
		assert.equal(cacheMarks.cacheMarkOf('https://example.com'), m1);
		assert.equal(cacheMarks.cacheMarkOf(null), '');
		const m1Sw = cacheMarks.cacheMarkOf('https://example.com', 'sw-a');
		assert.notEqual(m1Sw, m1);

		let keptSecret = '';
		cacheMarks.keepCacheSecretWith(async (fresh) => {
			keptSecret = fresh;
			throw new Error('disk full');
		});
		await cacheMarks.renewCacheSecret();
		assert.match(keptSecret, /^[0-9a-f]{64}$/);
		assert.notEqual(keptSecret, s1);
		assert.notEqual(cacheMarks.cacheMarkOf('https://example.com'), m1);

		// blinkHeaderMap: case-insensitive 24-bit non-zero hashes & deterministic bucket order
		const hSingleA = blink.blinkHeaderHash('A');
		const hSinglea = blink.blinkHeaderHash('a');
		assert.equal(hSingleA, hSinglea);
		assert.ok(hSingleA > 0 && hSingleA <= 0xffffff);

		assert.equal(
			blink.blinkHeaderHash('User-Agent'),
			blink.blinkHeaderHash('user-agent'),
		);
		const hEmpty = blink.blinkHeaderHash('');
		assert.ok(hEmpty > 0 && hEmpty <= 0xffffff);

		assert.deepEqual(blink.blinkHeaderMapOrder([]), []);
		assert.deepEqual(blink.blinkHeaderMapOrder(['accept']), ['accept']);
		const names = [
			'sec-ch-ua',
			'sec-ch-ua-mobile',
			'sec-ch-ua-platform',
			'user-agent',
			'x-custom-1',
			'x-custom-2',
			'x-custom-3',
			'x-custom-4',
			'x-custom-5',
		];
		const ordered1 = blink.blinkHeaderMapOrder(names);
		const ordered2 = blink.blinkHeaderMapOrder(names);
		assert.deepEqual(ordered1, ordered2);
		assert.deepEqual([...ordered1].sort(), [...names].sort());

		// headerOrder: chromePriority and queueUrgency
		assert.equal(
			order.chromePriority({
				navigation: true,
				destination: 'document',
				mode: 'navigate',
				method: 'GET',
			}),
			'u=0, i',
		);
		assert.equal(
			order.chromePriority({
				navigation: false,
				destination: 'style',
				mode: 'no-cors',
				method: 'GET',
			}),
			'u=0',
		);
		assert.equal(
			order.chromePriority({
				navigation: false,
				destination: 'script',
				mode: 'no-cors',
				method: 'GET',
			}),
			null,
		);
		assert.equal(
			order.chromePriority({
				navigation: false,
				destination: 'image',
				mode: 'no-cors',
				method: 'GET',
			}),
			'i',
		);
		assert.equal(
			order.chromePriority({
				navigation: false,
				destination: 'worker',
				mode: 'same-origin',
				method: 'GET',
			}),
			'u=4, i',
		);
		assert.equal(
			order.chromePriority({
				navigation: false,
				destination: 'empty',
				mode: 'cors',
				method: 'GET',
			}),
			'u=1, i',
		);
		assert.equal(
			order.queueUrgency({
				navigation: false,
				destination: 'script',
				mode: 'no-cors',
				method: 'GET',
			}),
			2,
		);
		assert.equal(
			order.queueUrgency({
				navigation: false,
				destination: 'image',
				mode: 'no-cors',
				method: 'GET',
			}),
			3,
		);
		assert.equal(
			order.queueUrgency({
				navigation: false,
				destination: 'report',
				mode: 'no-cors',
				method: 'POST',
			}),
			4,
		);

		// headerOrder: preflight places Sec-Fetch-Mode before Sec-Fetch-Site
		const preflight = order.chromeOrderedHeaders(
			new Headers({
				origin: 'https://app.example',
				'sec-fetch-site': 'cross-site',
				'sec-fetch-mode': 'cors',
				'sec-fetch-dest': 'empty',
				'access-control-request-method': 'POST',
				accept: '*/*',
			}),
			{
				navigation: false,
				destination: 'empty',
				mode: 'cors',
				method: 'OPTIONS',
				preflight: true,
			},
		);
		const preflightNames = preflight.map(([k]) => k);
		assert.ok(
			preflightNames.indexOf('Sec-Fetch-Mode') <
				preflightNames.indexOf('Sec-Fetch-Site'),
		);
		assert.equal(
			preflight.find(([k]) => k === 'Accept-Encoding')?.[1],
			order.CHROME_ACCEPT_ENCODING,
		);

		// headerOrder: POST navigation adds Cache-Control: max-age=0 and keeps hints/priority lowercase
		const navPost = order.chromeOrderedHeaders(
			new Headers({
				'content-length': '12',
				'user-agent': 'TestUA',
				'sec-ch-ua': '"Test";v="1"',
				accept: 'text/html',
			}),
			{
				navigation: true,
				destination: 'document',
				mode: 'navigate',
				method: 'POST',
			},
		);
		const navNames = navPost.map(([k]) => k);
		assert.equal(navNames[0], 'Content-Length');
		assert.equal(
			navPost.find(([k]) => k === 'Cache-Control')?.[1],
			'max-age=0',
		);
		assert.ok(navNames.includes('sec-ch-ua'));
		assert.equal(navPost.find(([k]) => k === 'priority')?.[1], 'u=0, i');

		// headerOrder: subresource reload adds Cache-Control/Pragma no-cache
		const reloadImg = order.chromeOrderedHeaders(
			new Headers({ 'user-agent': 'TestUA', accept: 'image/*' }),
			{
				navigation: false,
				destination: 'image',
				mode: 'no-cors',
				method: 'GET',
				cache: 'reload',
			},
		);
		assert.equal(
			reloadImg.find(([k]) => k === 'Cache-Control')?.[1],
			'no-cache',
		);
		assert.equal(reloadImg.find(([k]) => k === 'Pragma')?.[1], 'no-cache');
		assert.equal(reloadImg.find(([k]) => k === 'priority')?.[1], 'i');
	} finally {
		cleanup();
	}
});
