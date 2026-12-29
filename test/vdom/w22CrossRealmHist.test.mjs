import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
	installWorkerDomGlobals,
	LayoutGeometryCache,
	ScopedStyleEngine,
	VirtualDocument,
} from '../../dist/vdom.mjs';

function flushMicrotasks(turns = 8) {
	let p = Promise.resolve();
	for (let i = 0; i < turns; i++) {
		p = p.then(() => undefined);
	}
	return p;
}

function createBridge(url, extraOptions = {}) {
	const target = {};
	const doc = new VirtualDocument({ url });
	doc.parseHTML('<!doctype html><html><head></head><body></body></html>');
	const styleEngine = new ScopedStyleEngine('test-scope');
	const urlChanges = [];
	const handle = installWorkerDomGlobals(target, {
		doc,
		styleEngine,
		url,
		onUrlChange: (nextUrl, meta) => {
			urlChanges.push({ url: nextUrl, meta });
		},
		...extraOptions,
	});
	return { target, doc, styleEngine, handle, urlChanges };
}

describe('w22 cross-realm History dispatch', () => {
	it('delegates pushState/replaceState/go/back/forward across bridges via WeakMap', async () => {
		const top = createBridge('https://www.youtube.com/');
		const iframe = createBridge('https://www.youtube.com/embed/blank');
		try {
			const topHistory = top.target.history;
			const iframeHistory = iframe.target.history;

			// YouTube Shorts pattern: call iframe's pushState with top's history as `this`
			iframeHistory.pushState.call(
				topHistory,
				{ page: 'shorts-1' },
				'',
				'/shorts/abc123',
			);
			assert.equal(
				top.target.location.href,
				'https://www.youtube.com/shorts/abc123',
			);
			assert.equal(topHistory.length, 2);
			assert.deepEqual(topHistory.state, { page: 'shorts-1' });
			assert.equal(top.urlChanges.length, 1);
			assert.equal(
				top.urlChanges[0].url,
				'https://www.youtube.com/shorts/abc123',
			);
			assert.equal(top.urlChanges[0].meta?.replace, undefined);
			// Child bridge must be untouched.
			assert.equal(
				iframe.target.location.href,
				'https://www.youtube.com/embed/blank',
			);
			assert.equal(iframeHistory.length, 1);
			assert.equal(iframe.urlChanges.length, 0);

			// replaceState with top's history as `this`
			iframeHistory.replaceState.call(
				topHistory,
				{ page: 'shorts-2' },
				'',
				'/shorts/def456',
			);
			assert.equal(
				top.target.location.href,
				'https://www.youtube.com/shorts/def456',
			);
			assert.equal(topHistory.length, 2);
			assert.deepEqual(topHistory.state, { page: 'shorts-2' });
			assert.equal(top.urlChanges.length, 2);
			assert.equal(
				top.urlChanges[1].url,
				'https://www.youtube.com/shorts/def456',
			);
			assert.equal(top.urlChanges[1].meta?.replace, true);

			// back / forward / go with top's history as `this`
			iframeHistory.back.call(topHistory);
			await flushMicrotasks();
			assert.equal(top.target.location.href, 'https://www.youtube.com/');
			assert.equal(top.urlChanges.length, 3);
			assert.equal(top.urlChanges[2].url, 'https://www.youtube.com/');

			iframeHistory.forward.call(topHistory);
			await flushMicrotasks();
			assert.equal(
				top.target.location.href,
				'https://www.youtube.com/shorts/def456',
			);
			assert.equal(top.urlChanges.length, 4);

			iframeHistory.go.call(topHistory, -1);
			await flushMicrotasks();
			assert.equal(top.target.location.href, 'https://www.youtube.com/');
			assert.equal(top.urlChanges.length, 5);
		} finally {
			iframe.handle.dispose();
			top.handle.dispose();
		}
	});

	it('isolates child iframe own history navigation from top onUrlChange', () => {
		const top = createBridge('https://www.youtube.com/shorts/start');
		try {
			const iframeEl = top.doc.createElement('iframe');
			iframeEl.setAttribute('src', 'https://www.youtube.com/about');
			top.doc.body.appendChild(iframeEl);

			const childWin = iframeEl.contentWindow;
			assert.ok(childWin, 'expected child iframe contentWindow');

			// Child's own pushState must NOT clobber top's URL or trigger top's onUrlChange.
			childWin.history.pushState({ child: true }, '', '/child-route');
			assert.equal(
				top.target.location.href,
				'https://www.youtube.com/shorts/start',
			);
			assert.equal(top.urlChanges.length, 0);

			// Cross-realm pushState targeting top's history MUST update top.
			childWin.history.pushState.call(
				top.target.history,
				{ top: true },
				'',
				'/shorts/next',
			);
			assert.equal(
				top.target.location.href,
				'https://www.youtube.com/shorts/next',
			);
			assert.equal(top.urlChanges.length, 1);
			assert.equal(
				top.urlChanges[0].url,
				'https://www.youtube.com/shorts/next',
			);
		} finally {
			top.handle.dispose();
		}
	});
});

describe('w22 Shorts player ResizeObserver & video metadata without SAB syncLayout', () => {
	it('notifies ResizeObserver when geometryCache updates #shorts-player from 0x0 to 341x607', async () => {
		const geometryCache = new LayoutGeometryCache();
		const bridge = createBridge('https://www.youtube.com/shorts/test', {
			geometryCache,
			// Explicitly no syncLayout (simulates crossOriginIsolated === false).
		});
		try {
			const player = bridge.doc.createElement('div');
			player.id = 'shorts-player';
			bridge.doc.body.appendChild(player);

			geometryCache.writeGeometry(player.nodeId, {
				x: 0,
				y: 0,
				width: 0,
				height: 0,
				scrollTop: 0,
				scrollLeft: 0,
			});

			const observations = [];
			const ro = new bridge.target.ResizeObserver((entries) => {
				for (const entry of entries) {
					observations.push({
						width: entry.contentRect.width,
						height: entry.contentRect.height,
						inlineSize: entry.contentBoxSize[0].inlineSize,
						blockSize: entry.contentBoxSize[0].blockSize,
					});
				}
			});
			ro.observe(player);
			await new Promise((r) => setTimeout(r, 10));

			assert.equal(observations.length, 1);
			assert.equal(observations[0].width, 0);
			assert.equal(observations[0].height, 0);

			// Simulate LAYOUT_SYNC updating #shorts-player to 341x607
			geometryCache.writeGeometry(player.nodeId, {
				x: 100,
				y: 56,
				width: 341,
				height: 607,
				scrollTop: 0,
				scrollLeft: 0,
			});
			bridge.handle.notifyLayoutChanged();
			await new Promise((r) => setTimeout(r, 10));

			assert.equal(observations.length, 2);
			assert.equal(observations[1].width, 341);
			assert.equal(observations[1].height, 607);
			assert.equal(observations[1].inlineSize, 341);
			assert.equal(observations[1].blockSize, 607);
		} finally {
			bridge.handle.dispose();
		}
	});

	it('updates videoWidth/videoHeight and dispatches loadedmetadata/resize without SAB syncLayout', () => {
		let mediaEventListener = null;
		const mediaBridge = {
			sendMediaCommand() {},
			onMediaEvent(cb) {
				mediaEventListener = cb;
				return () => {
					if (mediaEventListener === cb) mediaEventListener = null;
				};
			},
		};
		const bridge = createBridge('https://www.youtube.com/shorts/test', {
			mediaBridge,
		});
		try {
			const video = bridge.doc.createElement('video');
			bridge.doc.body.appendChild(video);

			const events = [];
			video.addEventListener('loadedmetadata', () => {
				events.push({
					type: 'loadedmetadata',
					w: video.videoWidth,
					h: video.videoHeight,
				});
			});
			video.addEventListener('resize', () => {
				events.push({
					type: 'resize',
					w: video.videoWidth,
					h: video.videoHeight,
				});
			});

			assert.equal(video.videoWidth, 0);
			assert.equal(video.videoHeight, 0);
			assert.ok(mediaEventListener, 'expected mediaBridge listener registered');

			mediaEventListener({
				kind: 'media',
				nodeId: video.nodeId,
				type: 'loadedmetadata',
				state: { videoWidth: 1080, videoHeight: 1920, readyState: 1 },
			});
			mediaEventListener({
				kind: 'media',
				nodeId: video.nodeId,
				type: 'resize',
				state: { videoWidth: 1080, videoHeight: 1920, readyState: 2 },
			});

			assert.equal(video.videoWidth, 1080);
			assert.equal(video.videoHeight, 1920);
			assert.deepEqual(events, [
				{ type: 'loadedmetadata', w: 1080, h: 1920 },
				{ type: 'resize', w: 1080, h: 1920 },
			]);
		} finally {
			bridge.handle.dispose();
		}
	});
});
