import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');
const shadowFramePath = path.join(rootDir, 'src/vdom/ShadowFrame.ts');
const mainJsPath = path.join(rootDir, 'demo/public/pm/main.js');

const shadowFrameSrc = fs.readFileSync(shadowFramePath, 'utf8');
const mainJsSrc = fs.readFileSync(mainJsPath, 'utf8');

function loadWispAvatarHarness({ fetchImpl } = {}) {
	const constMatch = mainJsSrc.match(
		/const wispAvatarCache = new Map\(\);\s*const MAX_WISP_AVATARS = (\d+);/,
	);
	assert.ok(
		constMatch,
		'Expected wispAvatarCache and MAX_WISP_AVATARS in demo/public/pm/main.js',
	);
	const fnStart = mainJsSrc.indexOf('function loadWispAvatar(avatarUrl)');
	assert.notEqual(
		fnStart,
		-1,
		'Expected loadWispAvatar function in demo/public/pm/main.js',
	);
	const fnEnd = mainJsSrc.indexOf('\nfunction applyWispAvatar(', fnStart);
	assert.notEqual(
		fnEnd,
		-1,
		'Expected applyWispAvatar after loadWispAvatar in demo/public/pm/main.js',
	);
	const fnSrc = mainJsSrc.slice(fnStart, fnEnd);

	let blobSeq = 0;
	const createdUrls = [];
	const revokedUrls = [];
	const defaultFetch = async () => ({
		type: 'image/png',
		bytes: new Uint8Array([1, 2, 3]),
	});

	const context = {
		wispFetchBytes: fetchImpl || defaultFetch,
		Blob: class FakeBlob {
			constructor(parts, opts) {
				this.parts = parts;
				this.type = opts?.type || '';
			}
		},
		URL: {
			createObjectURL() {
				const url = `blob:avatar-${++blobSeq}`;
				createdUrls.push(url);
				return url;
			},
			revokeObjectURL(url) {
				revokedUrls.push(url);
			},
		},
	};
	vm.createContext(context);
	vm.runInContext(
		`${constMatch[0]}\n${fnSrc}\nthis.__cache = wispAvatarCache;\nthis.__max = MAX_WISP_AVATARS;\nthis.__load = loadWispAvatar;`,
		context,
	);
	return {
		cache: context.__cache,
		max: context.__max,
		loadWispAvatar: context.__load,
		createdUrls,
		revokedUrls,
	};
}

function extractSetActiveBlobUrlBody() {
	const start = shadowFrameSrc.indexOf(
		'private setActiveBlobUrl(targetHref: string, blobUrl: string): void {',
	);
	assert.notEqual(
		start,
		-1,
		'Expected setActiveBlobUrl helper in ShadowFrame.ts',
	);
	const openBrace = shadowFrameSrc.indexOf('{', start);
	let depth = 0;
	for (let i = openBrace; i < shadowFrameSrc.length; i++) {
		if (shadowFrameSrc[i] === '{') depth++;
		else if (shadowFrameSrc[i] === '}') {
			depth--;
			if (depth === 0) {
				return shadowFrameSrc.slice(openBrace + 1, i);
			}
		}
	}
	throw new Error('Could not find closing brace for setActiveBlobUrl');
}

test('ShadowFrame.ts reuses seeded activeBlobUrls in loadAssetBlobUrl and revokes displaced URLs', () => {
	assert.match(
		shadowFrameSrc,
		/private setActiveBlobUrl\(targetHref: string, blobUrl: string\): void/,
		'ShadowFrame should centralize activeBlobUrls writes in setActiveBlobUrl',
	);

	// No raw activeBlobUrls.set outside setActiveBlobUrl.
	const rawSets = shadowFrameSrc.match(/this\.activeBlobUrls\.set\(/g) || [];
	assert.equal(
		rawSets.length,
		1,
		'Only setActiveBlobUrl should call this.activeBlobUrls.set directly',
	);

	// Both seedEdgeBlobUrl and loadAssetBlobUrl should use setActiveBlobUrl.
	const helperCalls =
		shadowFrameSrc.match(/this\.setActiveBlobUrl\(targetHref, blobUrl\);/g) ||
		[];
	assert.equal(
		helperCalls.length,
		2,
		'Both seedEdgeBlobUrl and loadAssetBlobUrl should call this.setActiveBlobUrl',
	);

	// loadAssetBlobUrl must check activeBlobUrls before calling URL.createObjectURL.
	const loadStart = shadowFrameSrc.indexOf('private loadAssetBlobUrl(');
	assert.notEqual(loadStart, -1);
	const loadSlice = shadowFrameSrc.slice(loadStart, loadStart + 5000);
	const existingCheckIdx = loadSlice.indexOf(
		'const existingBlobUrl = this.activeBlobUrls.get(targetHref);',
	);
	const createUrlIdx = loadSlice.indexOf('URL.createObjectURL(');
	assert.notEqual(
		existingCheckIdx,
		-1,
		'loadAssetBlobUrl must check this.activeBlobUrls.get(targetHref)',
	);
	assert.notEqual(createUrlIdx, -1);
	assert.ok(
		existingCheckIdx < createUrlIdx,
		'loadAssetBlobUrl must reuse existingBlobUrl BEFORE calling URL.createObjectURL',
	);
	assert.match(
		loadSlice.slice(existingCheckIdx, createUrlIdx),
		/if \(existingBlobUrl\)\s*\{\s*finish\(existingBlobUrl\);\s*return;\s*\}/,
		'loadAssetBlobUrl should return existingBlobUrl early via finish()',
	);
});

test('ShadowFrame setActiveBlobUrl revokes displaced blob URL and skips self-revoke', () => {
	const body = extractSetActiveBlobUrlBody();
	const revoked = [];
	const map = new Map();
	let throwOnRevoke = false;

	const ctx = {
		URL: {
			revokeObjectURL(url) {
				if (throwOnRevoke) throw new Error('revoke failed');
				revoked.push(url);
			},
		},
		setActiveBlobUrl: null,
	};
	vm.createContext(ctx);
	vm.runInContext(
		`this.setActiveBlobUrl = function(targetHref, blobUrl) { ${body} };`,
		ctx,
	);
	const host = { activeBlobUrls: map };

	ctx.setActiveBlobUrl.call(host, 'https://a.test/x.png', 'blob:1');
	assert.equal(map.get('https://a.test/x.png'), 'blob:1');
	assert.deepEqual(revoked, []);

	// Re-setting same URL must not revoke it.
	ctx.setActiveBlobUrl.call(host, 'https://a.test/x.png', 'blob:1');
	assert.equal(map.get('https://a.test/x.png'), 'blob:1');
	assert.deepEqual(revoked, []);

	// Overwriting with a new URL must revoke the displaced URL.
	ctx.setActiveBlobUrl.call(host, 'https://a.test/x.png', 'blob:2');
	assert.equal(map.get('https://a.test/x.png'), 'blob:2');
	assert.deepEqual(revoked, ['blob:1']);

	// Revoke errors must not prevent updating the map.
	throwOnRevoke = true;
	ctx.setActiveBlobUrl.call(host, 'https://a.test/x.png', 'blob:3');
	assert.equal(map.get('https://a.test/x.png'), 'blob:3');
});

test('main.js loadWispAvatar enforces LRU cap and revokes evicted blob URLs', async () => {
	const h = loadWispAvatarHarness();
	assert.equal(h.max, 64);

	// Fill cache to capacity (0..63).
	const urls = [];
	for (let i = 0; i < h.max; i++) {
		urls.push(await h.loadWispAvatar(`https://avatars.test/${i}.png`));
	}
	assert.equal(h.cache.size, 64);
	assert.equal(h.revokedUrls.length, 0);

	// Touch entry 0 so it becomes most-recently-used; entry 1 should be evicted next.
	const hit0 = await h.loadWispAvatar('https://avatars.test/0.png');
	assert.equal(hit0, urls[0]);
	assert.equal(h.cache.size, 64);

	// Add entry 64 -> evicts entry 1 and revokes its blob URL.
	await h.loadWispAvatar('https://avatars.test/64.png');
	await new Promise((r) => setImmediate(r));
	assert.equal(h.cache.size, 64);
	assert.equal(h.cache.has('https://avatars.test/0.png'), true);
	assert.equal(h.cache.has('https://avatars.test/1.png'), false);
	assert.deepEqual(h.revokedUrls, [urls[1]]);
});

test('main.js loadWispAvatar revokes in-flight evicted blob URLs and ignores non-blob values', async () => {
	const resolvers = new Map();
	const h = loadWispAvatarHarness({
		fetchImpl: (url) => {
			if (url.includes('non-image')) {
				return Promise.resolve({
					type: 'text/plain',
					bytes: new Uint8Array([0]),
				});
			}
			if (url.includes('slow')) {
				return new Promise((resolve) => {
					resolvers.set(url, () =>
						resolve({
							type: 'image/png',
							bytes: new Uint8Array([1, 2, 3]),
						}),
					);
				});
			}
			return Promise.resolve({
				type: 'image/png',
				bytes: new Uint8Array([1, 2, 3]),
			});
		},
	});

	// Entry 0: non-image (resolves to null) -> must not revoke anything.
	const nonImg = await h.loadWispAvatar('https://avatars.test/non-image.png');
	assert.equal(nonImg, null);

	// Entry 1: slow in-flight avatar that will be evicted before resolving.
	const slowPromise = h.loadWispAvatar('https://avatars.test/slow.png');

	// Fill remaining entries to force eviction of both entry 0 and entry 1.
	for (let i = 0; i < h.max; i++) {
		await h.loadWispAvatar(`https://avatars.test/fill-${i}.png`);
	}
	await new Promise((r) => setImmediate(r));
	assert.equal(h.cache.size, 64);
	assert.equal(h.cache.has('https://avatars.test/non-image.png'), false);
	assert.equal(h.cache.has('https://avatars.test/slow.png'), false);
	assert.equal(h.revokedUrls.length, 0);

	// Now resolve the evicted slow avatar -> its newly created blob URL must be revoked.
	resolvers.get('https://avatars.test/slow.png')();
	const slowBlobUrl = await slowPromise;
	await new Promise((r) => setImmediate(r));
	assert.ok(slowBlobUrl.startsWith('blob:'));
	assert.deepEqual(h.revokedUrls, [slowBlobUrl]);
});
