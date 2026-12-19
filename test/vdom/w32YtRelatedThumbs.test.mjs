import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');

let tmpDir;
let vdomMod;

before(async () => {
	tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'w32-yt-related-thumbs-'));
	const outPath = path.join(tmpDir, 'vdomIndex.mjs');
	await esbuild.build({
		entryPoints: [path.join(REPO_ROOT, 'src/vdom/index.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: outPath,
		logLevel: 'silent',
	});
	vdomMod = await import(pathToFileURL(outPath).href);
});

after(async () => {
	if (tmpDir) {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

function createWatchHarness() {
	const {
		VirtualDocument,
		installWorkerDomGlobals,
		ScopedStyleEngine,
		LayoutGeometryCache,
	} = vdomMod;

	const doc = new VirtualDocument({
		url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
	});
	doc.parseHTML(
		'<!doctype html><html><body><div id="related"></div></body></html>',
	);
	const geometryCache = new LayoutGeometryCache({
		useSharedArrayBuffer: false,
	});
	const observeCalls = [];
	const target = {};
	const handle = installWorkerDomGlobals(target, {
		doc,
		styleEngine: new ScopedStyleEngine('yt-rel-w32'),
		geometryCache,
		url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
		origin: 'https://www.youtube.com',
		innerWidth: 1280,
		innerHeight: 703,
		onObserveLayout: (nodeId, observe) => {
			observeCalls.push({ nodeId, observe });
		},
	});
	return { doc, geometryCache, target, handle, observeCalls };
}

describe('Wave 32: YouTube /watch #related blank white thumbnails (IntersectionObserver macrotask delivery)', () => {
	test('pre-measured cards #0..#3 do NOT fire in a microtask and batch-deliver in the next macrotask', async () => {
		const { doc, geometryCache, target, handle } = createWatchHarness();
		try {
			const rel = doc.querySelector('#related');
			const imgs = [];
			for (let i = 0; i < 4; i++) {
				const img = doc.createElement('img');
				img.className = 'ytCoreImageHost';
				rel.appendChild(img);
				imgs.push(img);
				// Simulate ViewportHost eager LAYOUT_SYNC arriving BEFORE io.observe(img)
				// (exactly what happens for YouTube #related cards #0..#3).
				geometryCache.writeGeometry(img.nodeId, {
					x: 897,
					y: 68 + i * 132,
					width: 220,
					height: 124,
					scrollTop: 0,
					scrollLeft: 0,
				});
				doc._onHostLayoutSync(img.nodeId, true);
			}

			// Mimic YouTube ytCoreImage: observes imgs first, then registers
			// pending thumbnail URLs in a microtask before the rendering turn.
			const pendingUrls = new Map();
			const callbackBatches = [];
			const io = new target.IntersectionObserver(
				(entries, obs) => {
					callbackBatches.push(entries.map((e) => e.target.nodeId));
					for (const e of entries) {
						if (!e.isIntersecting) continue;
						const url = pendingUrls.get(e.target);
						if (!url) continue;
						e.target.setAttribute('src', url);
						obs.unobserve(e.target);
					}
				},
				{ rootMargin: '10%', threshold: 0.01 },
			);

			for (const img of imgs) {
				io.observe(img);
			}
			// Register image metadata in a microtask after observe()
			// (would miss if IntersectionObserver illegally fired in queueMicrotask).
			queueMicrotask(() => {
				for (let i = 0; i < imgs.length; i++) {
					pendingUrls.set(
						imgs[i],
						`https://i.ytimg.com/vi/card${i}/hqdefault.jpg`,
					);
				}
			});

			// Drain microtasks — IntersectionObserver MUST NOT have fired yet.
			await Promise.resolve();
			await Promise.resolve();
			assert.equal(
				callbackBatches.length,
				0,
				'IntersectionObserver must never deliver initial entries in a microtask',
			);

			// Wait for the next macrotask turn.
			await new Promise((r) => setTimeout(r, 20));

			assert.equal(
				callbackBatches.length,
				1,
				'All 4 pre-measured cards observed in the same turn should batch into one callback',
			);
			assert.equal(callbackBatches[0].length, 4);
			for (let i = 0; i < imgs.length; i++) {
				assert.equal(
					imgs[i].getAttribute('src'),
					`https://i.ytimg.com/vi/card${i}/hqdefault.jpg`,
					`Card #${i} thumbnail src must be loaded`,
				);
			}
			io.disconnect();
		} finally {
			handle.dispose();
		}
	});

	test('same-turn notifyLayoutChanged() does not prematurely deliver pending initial targets in a microtask', async () => {
		const { doc, geometryCache, target, handle } = createWatchHarness();
		try {
			const rel = doc.querySelector('#related');
			const img = doc.createElement('img');
			img.className = 'ytCoreImageHost';
			rel.appendChild(img);
			geometryCache.writeGeometry(img.nodeId, {
				x: 901,
				y: 68,
				width: 217,
				height: 122,
				scrollTop: 0,
				scrollLeft: 0,
			});
			doc._onHostLayoutSync(img.nodeId, true);

			let fired = 0;
			const io = new target.IntersectionObserver((entries) => {
				fired += entries.length;
			});
			io.observe(img);
			// Trigger a synchronous layout notification in the same turn.
			handle.notifyLayoutChanged();

			await Promise.resolve();
			await Promise.resolve();
			assert.equal(
				fired,
				0,
				'notifyLayoutChanged() in the same turn must not deliver initial entry in a microtask',
			);

			await new Promise((r) => setTimeout(r, 20));
			assert.equal(fired, 1);
			io.disconnect();
		} finally {
			handle.dispose();
		}
	});

	test('mixed pre-measured cards #0..#3 and delayed LAYOUT_SYNC cards #4..#5 all load', async () => {
		const { doc, geometryCache, target, handle } = createWatchHarness();
		try {
			const rel = doc.querySelector('#related');
			const imgs = [];
			for (let i = 0; i < 6; i++) {
				const img = doc.createElement('img');
				img.className = 'ytCoreImageHost';
				rel.appendChild(img);
				imgs.push(img);
			}
			// Cards #0..#3 are eagerly measured before observe().
			for (let i = 0; i < 4; i++) {
				geometryCache.writeGeometry(imgs[i].nodeId, {
					x: 901,
					y: 68 + i * 130,
					width: 217,
					height: 122,
					scrollTop: 0,
					scrollLeft: 0,
				});
				doc._onHostLayoutSync(imgs[i].nodeId, true);
			}

			const loaded = new Set();
			const io = new target.IntersectionObserver(
				(entries, obs) => {
					for (const e of entries) {
						if (e.isIntersecting && e.boundingClientRect.width > 0) {
							loaded.add(e.target.nodeId);
							e.target.setAttribute(
								'src',
								`https://i.ytimg.com/vi/n${e.target.nodeId}/hqdefault.jpg`,
							);
							obs.unobserve(e.target);
						}
					}
				},
				{ rootMargin: '10%', threshold: 0.01 },
			);

			for (const img of imgs) io.observe(img);

			await new Promise((r) => setTimeout(r, 20));
			// Cards #0..#3 loaded in initial macrotask; cards #4..#5 still awaiting LAYOUT_SYNC.
			for (let i = 0; i < 4; i++) {
				assert.equal(loaded.has(imgs[i].nodeId), true);
			}
			assert.equal(loaded.has(imgs[4].nodeId), false);
			assert.equal(loaded.has(imgs[5].nodeId), false);

			// Now host LAYOUT_SYNC arrives for cards #4 and #5.
			for (let i = 4; i < 6; i++) {
				geometryCache.writeGeometry(imgs[i].nodeId, {
					x: 901,
					y: 68 + i * 130,
					width: 217,
					height: 122,
					scrollTop: 0,
					scrollLeft: 0,
				});
				doc._onHostLayoutSync(imgs[i].nodeId, true);
			}
			handle.notifyLayoutChanged();

			await new Promise((r) => setTimeout(r, 20));
			for (let i = 0; i < 6; i++) {
				assert.equal(
					loaded.has(imgs[i].nodeId),
					true,
					`Card #${i} should be loaded`,
				);
			}
			io.disconnect();
		} finally {
			handle.dispose();
		}
	});

	test('unobserve() before macrotask cancels delivery and duplicate observe() is a no-op', async () => {
		const { doc, geometryCache, target, handle, observeCalls } =
			createWatchHarness();
		try {
			const rel = doc.querySelector('#related');
			const imgA = doc.createElement('img');
			const imgB = doc.createElement('img');
			rel.appendChild(imgA);
			rel.appendChild(imgB);
			for (const img of [imgA, imgB]) {
				geometryCache.writeGeometry(img.nodeId, {
					x: 901,
					y: 68,
					width: 217,
					height: 122,
					scrollTop: 0,
					scrollLeft: 0,
				});
				doc._onHostLayoutSync(img.nodeId, true);
			}

			const seen = [];
			const io = new target.IntersectionObserver((entries) => {
				for (const e of entries) seen.push(e.target.nodeId);
			});

			io.observe(imgA);
			io.unobserve(imgA);

			io.observe(imgB);
			io.observe(imgB); // Duplicate observe must be a no-op.

			await new Promise((r) => setTimeout(r, 20));
			assert.deepEqual(seen, [imgB.nodeId]);
			assert.equal(
				observeCalls.filter((c) => c.nodeId === imgB.nodeId && c.observe)
					.length,
				1,
			);
			io.disconnect();
		} finally {
			handle.dispose();
		}
	});
});
