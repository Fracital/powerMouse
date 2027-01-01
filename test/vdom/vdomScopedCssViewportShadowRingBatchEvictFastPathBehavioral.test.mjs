import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';

test('ScopedCSS scopeCssCache uses single-iterator eviction without keys().next().value', () => {
	const src = fs.readFileSync('src/vdom/ScopedCSS.ts', 'utf8');
	assert.equal(src.includes('scopeCssCache.keys().next().value'), false);
	assert.match(src, /for \(const \[oldestKey, oldest\] of scopeCssCache\)/);
});

test('MutationRing, ShadowFrame, and ViewportHost assigned sites drop keys().next().value', () => {
	const ringSrc = fs.readFileSync('src/vdom/MutationRing.ts', 'utf8');
	assert.equal(ringSrc.includes('this.overflow.keys().next().value'), false);

	const shadowSrc = fs.readFileSync('src/vdom/ShadowFrame.ts', 'utf8');
	assert.equal(
		shadowSrc.includes('this.pendingWsHandoffs.keys().next().value'),
		false,
	);
	assert.equal(
		shadowSrc.includes('this.activeBlobUrls.keys().next().value'),
		false,
	);

	const vpSrc = fs.readFileSync('src/vdom/ViewportHost.ts', 'utf8');
	assert.equal(
		vpSrc.includes('this.resolvedBlobUrls.keys().next().value'),
		false,
	);
	assert.equal(
		vpSrc.includes('this.detachedMediaNodes.keys().next().value'),
		false,
	);
	assert.equal(
		vpSrc.includes('this.pendingMediaCommands.keys().next().value'),
		false,
	);
	assert.equal(
		vpSrc.includes('this.pendingMsAttachCommands.keys().next().value'),
		false,
	);
});

test('single-iterator batch eviction preserves byte budget and FIFO order', () => {
	const MAX_ENTRIES = 512;
	const MAX_BYTES = 1024;
	const cache = new Map();
	const byText = new Map();
	let cacheBytes = 0;
	let evictions = 0;

	const put = (key, css, bytes) => {
		if (cache.size >= MAX_ENTRIES || cacheBytes + bytes > MAX_BYTES) {
			const targetDrop =
				cache.size >= MAX_ENTRIES ? Math.max(1, MAX_ENTRIES >> 3) : 1;
			let dropped = 0;
			for (const [oldestKey, oldest] of cache) {
				if (
					dropped >= targetDrop &&
					cache.size < MAX_ENTRIES &&
					cacheBytes + bytes <= MAX_BYTES
				) {
					break;
				}
				cache.delete(oldestKey);
				if (byText.get(oldest.css) === oldest) byText.delete(oldest.css);
				cacheBytes = Math.max(0, cacheBytes - oldest.bytes);
				evictions += 1;
				dropped += 1;
			}
		}
		const entry = { css, bytes };
		cache.set(key, entry);
		byText.set(css, entry);
		cacheBytes += bytes;
	};

	for (let i = 0; i < 6; i++) put(`k${i}`, `c${i}`, 200);
	assert.equal(evictions, 1);
	assert.equal(cache.has('k0'), false);
	assert.equal(byText.has('c0'), false);
	assert.equal(cache.size, 5);
	assert.equal(cacheBytes, 1000);
});
