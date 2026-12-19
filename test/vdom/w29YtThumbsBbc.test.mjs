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
let virtualDomMod;
let bridgeMod;
let styleMod;
let ringMod;

before(async () => {
	tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'w29-yt-thumbs-bbc-'));
	const entries = [
		['VirtualDOM.ts', 'VirtualDOM.mjs'],
		['WorkerDomBridge.ts', 'WorkerDomBridge.mjs'],
		['ScopedCSS.ts', 'ScopedCSS.mjs'],
		['MutationRing.ts', 'MutationRing.mjs'],
	];
	await Promise.all(
		entries.map(([src, out]) =>
			esbuild.build({
				entryPoints: [path.join(REPO_ROOT, 'src/vdom', src)],
				bundle: true,
				format: 'esm',
				platform: 'node',
				outfile: path.join(tmpDir, out),
				logLevel: 'silent',
			}),
		),
	);
	[virtualDomMod, bridgeMod, styleMod, ringMod] = await Promise.all(
		entries.map(
			([, out]) => import(pathToFileURL(path.join(tmpDir, out)).href),
		),
	);
});

after(async () => {
	if (tmpDir) {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

describe('Wave 29 YouTube #related thumbnails IntersectionObserver & geometry perf', () => {
	test('applyFullViewportCssFallback does NOT invoke styleEngine.getComputedStyle on nested imgs/divs during IntersectionObserver polls', async () => {
		const { VirtualDocument } = virtualDomMod;
		const { installWorkerDomGlobals } = bridgeMod;
		const { ScopedStyleEngine } = styleMod;
		const { LayoutGeometryCache } = ringMod;

		const doc = new VirtualDocument({
			url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
		});
		doc.parseHTML(
			'<!doctype html><html><body><div id="related"></div></body></html>',
		);

		const styleEngine = new ScopedStyleEngine('yt-w29');
		styleEngine.addStylesheet(
			'.ytCoreImageHost { display: inline-block; visibility: hidden; } .ytCoreImageLoaded { visibility: visible; }',
		);

		let computedStyleCalls = 0;
		const origGetComputedStyle = styleEngine.getComputedStyle.bind(styleEngine);
		styleEngine.getComputedStyle = (el) => {
			computedStyleCalls++;
			return origGetComputedStyle(el);
		};

		const geometryCache = new LayoutGeometryCache({
			useSharedArrayBuffer: false,
		});
		const observed = [];
		const target = {};
		const handle = installWorkerDomGlobals(target, {
			doc,
			styleEngine,
			geometryCache,
			url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
			origin: 'https://www.youtube.com',
			innerWidth: 1280,
			innerHeight: 800,
			onObserveLayout: (nodeId, obs) => {
				if (obs) observed.push(nodeId);
			},
		});

		try {
			const related = doc.querySelector('#related');
			const imgs = [];
			for (let i = 0; i < 40; i++) {
				const lockup = doc.createElement('yt-lockup-view-model');
				const thumbWrap = doc.createElement('div');
				thumbWrap.className = 'ytThumbnailViewModelImage';
				const img = doc.createElement('img');
				img.className =
					'ytCoreImageHost ytCoreImageFillParentHeight ytCoreImageFillParentWidth ytCoreImageContentModeScaleAspectFill';
				img.onViewportEntered = () => {
					img.setAttribute(
						'src',
						`https://i.ytimg.com/vi/vid_${i}/hqdefault.jpg`,
					);
				};
				thumbWrap.appendChild(img);
				lockup.appendChild(thumbWrap);
				related.appendChild(lockup);
				imgs.push(img);
			}

			// Exact YouTube ytCoreImage IntersectionObserver pattern (rootMargin: '10%', threshold: 0.01)
			const io = new target.IntersectionObserver(
				(entries, obs) => {
					entries
						.filter((e) => e.intersectionRect.height > 0)
						.forEach((e) => {
							const el = e.target;
							if (typeof el.onViewportEntered === 'function') {
								el.onViewportEntered();
							}
							obs.unobserve(el);
						});
				},
				{ rootMargin: '10%', threshold: 0.01 },
			);

			for (const img of imgs) {
				io.observe(img);
			}
			assert.equal(observed.length, 40);

			// Simulate host LAYOUT_SYNC publishing thumbnail geometry for first 8 visible cards
			for (let i = 0; i < 8; i++) {
				geometryCache.writeGeometry(imgs[i].nodeId, {
					x: 897,
					y: 68 + i * 132,
					width: 220,
					height: 124,
					scrollTop: 0,
					scrollLeft: 0,
				});
			}
			// Simulate repeated LAYOUT_SYNC ticks (as YouTube video playback / scroll produces)
			for (let tick = 0; tick < 5; tick++) {
				doc._onHostLayoutSync(imgs[0].nodeId, true);
				handle.notifyLayoutChanged();
				await new Promise((r) => setTimeout(r, 15));
			}

			// Zero getComputedStyle calls should have been triggered on nested <img> nodes!
			assert.equal(
				computedStyleCalls,
				0,
				`Expected 0 styleEngine.getComputedStyle calls for nested <img> nodes, got ${computedStyleCalls}`,
			);

			// All visible #related thumbnails (y=68..728 within 800px + 10% = 880px) must have src populated
			for (let i = 0; i < 6; i++) {
				assert.equal(
					imgs[i].getAttribute('src'),
					`https://i.ytimg.com/vi/vid_${i}/hqdefault.jpg`,
					`Visible thumbnail #${i} should have src assigned via onViewportEntered`,
				);
			}
			io.disconnect();
		} finally {
			handle.dispose();
		}
	});

	test('applyFullViewportCssFallback still preserves fullscreen fixed canvas viewport fallback', () => {
		const { VirtualDocument } = virtualDomMod;
		const { installWorkerDomGlobals } = bridgeMod;
		const { ScopedStyleEngine } = styleMod;
		const { LayoutGeometryCache } = ringMod;

		const doc = new VirtualDocument({ url: 'https://krunk.io/' });
		doc.parseHTML(
			'<!doctype html><html><body><div id="wrap"></div></body></html>',
		);
		const styleEngine = new ScopedStyleEngine('krunk-w29');
		styleEngine.addStylesheet(
			'#canvas { position: fixed; left: 0; top: 0; width: 100%; height: 100%; }',
		);
		const geometryCache = new LayoutGeometryCache({
			useSharedArrayBuffer: false,
		});
		const target = {};
		const handle = installWorkerDomGlobals(target, {
			doc,
			styleEngine,
			geometryCache,
			url: 'https://krunk.io/',
			innerWidth: 1280,
			innerHeight: 720,
		});

		try {
			const wrap = doc.querySelector('#wrap');
			const canvas = doc.createElement('canvas');
			canvas.setAttribute('id', 'canvas');
			wrap.appendChild(canvas);
			geometryCache.writeGeometry(canvas.nodeId, {
				x: 0,
				y: 0,
				width: 300,
				height: 150,
				scrollTop: 0,
				scrollLeft: 0,
			});

			const rect = canvas.getBoundingClientRect();
			assert.equal(rect.width, 1280);
			assert.equal(rect.height, 720);
		} finally {
			handle.dispose();
		}
	});

	test('IntersectionObserver._checkChanges reads each target geometry once per poll pass (not twice)', async () => {
		const { VirtualDocument } = virtualDomMod;
		const { installWorkerDomGlobals } = bridgeMod;
		const { ScopedStyleEngine } = styleMod;
		const { LayoutGeometryCache } = ringMod;

		const doc = new VirtualDocument({
			url: 'https://www.youtube.com/watch?v=test',
		});
		doc.parseHTML(
			'<!doctype html><html><body><div id="root"></div></body></html>',
		);

		const geometryCache = new LayoutGeometryCache({
			useSharedArrayBuffer: false,
		});
		const target = {};
		const handle = installWorkerDomGlobals(target, {
			doc,
			styleEngine: new ScopedStyleEngine('yt-reads'),
			geometryCache,
			url: 'https://www.youtube.com/watch?v=test',
			innerWidth: 1280,
			innerHeight: 800,
			onObserveLayout: () => {},
		});

		try {
			const root = doc.querySelector('#root');
			const els = [];
			for (let i = 0; i < 10; i++) {
				const el = doc.createElement('div');
				root.appendChild(el);
				geometryCache.writeGeometry(el.nodeId, {
					x: 0,
					y: 2000 + i * 100, // offscreen so they remain observed
					width: 100,
					height: 100,
					scrollTop: 0,
					scrollLeft: 0,
				});
				els.push(el);
			}

			const io = new target.IntersectionObserver(() => {}, {
				rootMargin: '10%',
				threshold: 0.01,
			});
			for (const el of els) io.observe(el);
			await new Promise((r) => setTimeout(r, 20));

			let readCount = 0;
			const origRead = doc._readGeometry.bind(doc);
			doc._readGeometry = (id) => {
				readCount++;
				return origRead(id);
			};

			doc._onHostLayoutSync(els[0].nodeId, true);
			handle.notifyLayoutChanged();
			await new Promise((r) => setTimeout(r, 20));

			// 10 targets => exactly 10 _readGeometry calls (1 per target, not 2-3 per target)
			assert.equal(readCount, 10);
			io.disconnect();
		} finally {
			handle.dispose();
		}
	});
});
