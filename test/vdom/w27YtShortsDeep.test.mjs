import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });

const bundlePath = `${outDir}w27-yt-shorts-deep-bundle.mjs`;

await esbuild.build({
	stdin: {
		contents: `
			export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
			export { ScopedStyleEngine } from './src/vdom/ScopedCSS.ts';
			export { LayoutGeometryCache } from './src/vdom/MutationRing.ts';
			export { installWorkerDomGlobals } from './src/vdom/WorkerDomBridge.ts';
		`,
		resolveDir: root,
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundlePath,
	logLevel: 'silent',
});

const {
	VirtualDocument,
	ScopedStyleEngine,
	LayoutGeometryCache,
	installWorkerDomGlobals,
} = await import(pathToFileURL(bundlePath).href);

function makeDocAbove4096() {
	const doc = new VirtualDocument();
	const html = doc.createElement('html');
	const body = doc.createElement('body');
	html.appendChild(body);
	doc.appendChild(html);
	// Simulate an SPA (e.g. YouTube Home -> Shorts) that has already allocated
	// more than LayoutGeometryCache's default 4096 fixed slots.
	for (let i = 0; i < 4200; i++) {
		doc.createElement('div');
	}
	return doc;
}

describe('Wave 27 YouTube Shorts SPA geometry & PFP >4096 nodeId overflow', () => {
	test('retains #shorts-player geometry and fires ResizeObserver for nodeId >= 4096', async () => {
		const doc = makeDocAbove4096();
		const geometryCache = new LayoutGeometryCache({
			useSharedArrayBuffer: false,
		});
		const extended = new Map();
		const target = {};
		const handle = installWorkerDomGlobals(target, {
			doc,
			styleEngine: new ScopedStyleEngine(),
			url: 'https://www.youtube.com/shorts/5jkLcG813vY',
			origin: 'https://www.youtube.com',
			geometryCache,
			getExtendedLayout: (id) => extended.get(id),
			onObserveLayout: () => {},
		});

		try {
			const player = doc.createElement('div');
			player.id = 'shorts-player';
			player.className = 'html5-video-player';
			const video = doc.createElement('video');
			video.className = 'video-stream html5-main-video';
			player.appendChild(video);
			doc.body.appendChild(player);

			assert.ok(
				player.nodeId >= 4096,
				`expected player.nodeId >= 4096, got ${player.nodeId}`,
			);
			assert.ok(
				video.nodeId >= 4096,
				`expected video.nodeId >= 4096, got ${video.nodeId}`,
			);

			const observedSizes = [];
			const ro = new target.ResizeObserver((entries) => {
				for (const e of entries) {
					observedSizes.push({
						w: e.contentRect.width,
						h: e.contentRect.height,
					});
					if (e.contentRect.width > 0 && e.contentRect.height > 0) {
						video.style.width = `${e.contentRect.width}px`;
						video.style.height = `${e.contentRect.height - 1}px`;
					}
				}
			});
			ro.observe(player);
			await new Promise((r) => setTimeout(r, 10));

			// Simulate host LAYOUT_SYNC writing real #shorts-player dimensions.
			const wrote = geometryCache.writeGeometry(player.nodeId, {
				x: 457,
				y: 64,
				width: 341,
				height: 607,
				scrollTop: 0,
				scrollLeft: 0,
			});
			assert.equal(wrote, true);
			extended.set(player.nodeId, {
				clientWidth: 341,
				clientHeight: 607,
				scrollWidth: 341,
				scrollHeight: 607,
				offsetTop: 0,
				offsetLeft: 457,
			});
			handle.notifyLayoutChanged();
			await new Promise((r) => setTimeout(r, 20));

			const rect = player.getBoundingClientRect();
			assert.equal(rect.width, 341);
			assert.equal(rect.height, 607);
			assert.equal(player.offsetWidth, 341);
			assert.equal(player.offsetHeight, 607);
			assert.equal(player.clientWidth, 341);
			assert.equal(player.clientHeight, 607);
			assert.ok(
				observedSizes.some((s) => s.w === 341 && s.h === 607),
				`expected ResizeObserver to deliver 341x607, got ${JSON.stringify(observedSizes)}`,
			);
			assert.equal(video.style.width, '341px');
			assert.equal(video.style.height, '606px');

			ro.disconnect();
		} finally {
			handle.dispose();
		}
	});

	test('delivers non-zero intersectionRect for 32x32 and 40x40 PFP imgs with nodeId >= 4096', async () => {
		const doc = makeDocAbove4096();
		const geometryCache = new LayoutGeometryCache({
			useSharedArrayBuffer: false,
		});
		const target = {};
		const handle = installWorkerDomGlobals(target, {
			doc,
			styleEngine: new ScopedStyleEngine(),
			url: 'https://www.youtube.com/shorts/bYFgZtlK3DY',
			origin: 'https://www.youtube.com',
			geometryCache,
			onObserveLayout: () => {},
		});

		try {
			const avatarImg = doc.createElement('img');
			avatarImg.className = 'ytCoreImageHost ytSpecAvatarShapeImage';
			avatarImg.onViewportEntered = () => {
				avatarImg.src = 'https://yt3.ggpht.com/avatar-32';
			};

			const pivotImg = doc.createElement('img');
			pivotImg.className = 'ytCoreImageHost ytwPivotButtonViewModelHostImage';
			pivotImg.onViewportEntered = () => {
				pivotImg.src = 'https://yt3.ggpht.com/pivot-40';
			};

			doc.body.appendChild(avatarImg);
			doc.body.appendChild(pivotImg);

			assert.ok(avatarImg.nodeId >= 4096);
			assert.ok(pivotImg.nodeId >= 4096);

			// Exact ytCoreImage IntersectionObserver pattern from YouTube Shorts.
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
			io.observe(avatarImg);
			io.observe(pivotImg);

			// Host LAYOUT_SYNC arrives shortly after observe().
			await new Promise((r) => setTimeout(r, 20));
			geometryCache.writeGeometry(avatarImg.nodeId, {
				x: 416,
				y: 640,
				width: 32,
				height: 32,
				scrollTop: 0,
				scrollLeft: 0,
			});
			geometryCache.writeGeometry(pivotImg.nodeId, {
				x: 800,
				y: 664,
				width: 40,
				height: 40,
				scrollTop: 0,
				scrollLeft: 0,
			});
			handle.notifyLayoutChanged();
			await new Promise((r) => setTimeout(r, 20));

			assert.equal(
				avatarImg.getAttribute('src'),
				'https://yt3.ggpht.com/avatar-32',
			);
			assert.equal(
				pivotImg.getAttribute('src'),
				'https://yt3.ggpht.com/pivot-40',
			);
			io.disconnect();
		} finally {
			handle.dispose();
		}
	});

	test('clearGeometry and dispose clean up overflow entries for nodeId >= 4096', () => {
		const doc = makeDocAbove4096();
		const geometryCache = new LayoutGeometryCache({
			useSharedArrayBuffer: false,
		});
		const target = {};
		const handle = installWorkerDomGlobals(target, {
			doc,
			styleEngine: new ScopedStyleEngine(),
			url: 'https://www.youtube.com/shorts/test',
			origin: 'https://www.youtube.com',
			geometryCache,
		});

		const elA = doc.createElement('div');
		const elB = doc.createElement('div');
		assert.ok(elA.nodeId >= 4096);
		assert.ok(elB.nodeId >= 4096);

		geometryCache.writeGeometry(elA.nodeId, {
			x: 10,
			y: 20,
			width: 100,
			height: 50,
			scrollTop: 0,
			scrollLeft: 0,
		});
		geometryCache.writeGeometry(elB.nodeId, {
			x: 30,
			y: 40,
			width: 200,
			height: 80,
			scrollTop: 0,
			scrollLeft: 0,
		});

		assert.deepEqual(geometryCache.readGeometry(elA.nodeId), {
			x: 10,
			y: 20,
			width: 100,
			height: 50,
			scrollTop: 0,
			scrollLeft: 0,
		});

		geometryCache.clearGeometry(elA.nodeId);
		assert.equal(geometryCache.readGeometry(elA.nodeId), null);
		assert.notEqual(geometryCache.readGeometry(elB.nodeId), null);

		handle.dispose();
		assert.equal(geometryCache.readGeometry(elB.nodeId), null);
	});
});
