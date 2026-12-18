import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
	installWorkerDomGlobals,
	installWorkerGraphicsMediaApis,
	MUTATION_OP,
	ViewportHost,
	VirtualDocument,
} from '../../dist/vdom.mjs';

function makeMockHostDoc() {
	class MockEl {
		constructor(tag) {
			this.nodeType = 1;
			this.tagName = tag.toUpperCase();
			this.attrs = new Map();
			this.children = [];
			this.parentNode = null;
			this.style = {
				cssText: '',
				setProperty() {},
				removeProperty() {},
			};
			this.listeners = new Map();
			this.rect = { x: 0, y: 0, left: 0, top: 0, width: 320, height: 180 };
			this.scrollTop = 0;
			this.scrollLeft = 0;
			this.clientWidth = 320;
			this.clientHeight = 180;
			this._src = '';
		}
		get src() {
			return this._src || this.attrs.get('src') || '';
		}
		set src(v) {
			this._src = String(v);
			this.attrs.set('src', String(v));
		}
		setAttribute(k, v) {
			this.attrs.set(k, String(v));
			if (k === 'src') this._src = String(v);
		}
		getAttribute(k) {
			return this.attrs.has(k) ? this.attrs.get(k) : null;
		}
		removeAttribute(k) {
			this.attrs.delete(k);
			if (k === 'src') this._src = '';
		}
		appendChild(child) {
			if (child.parentNode) {
				const idx = child.parentNode.children.indexOf(child);
				if (idx >= 0) child.parentNode.children.splice(idx, 1);
			}
			child.parentNode = this;
			this.children.push(child);
			return child;
		}
		removeChild(child) {
			const idx = this.children.indexOf(child);
			if (idx >= 0) this.children.splice(idx, 1);
			child.parentNode = null;
			return child;
		}
		insertBefore(child, ref) {
			if (!ref) return this.appendChild(child);
			const idx = this.children.indexOf(ref);
			if (idx < 0) return this.appendChild(child);
			child.parentNode = this;
			this.children.splice(idx, 0, child);
			return child;
		}
		contains(other) {
			let cur = other;
			while (cur) {
				if (cur === this) return true;
				cur = cur.parentNode;
			}
			return false;
		}
		addEventListener(type, fn) {
			if (!this.listeners.has(type)) this.listeners.set(type, new Set());
			this.listeners.get(type).add(fn);
		}
		removeEventListener(type, fn) {
			this.listeners.get(type)?.delete(fn);
		}
		dispatchEvent(ev) {
			for (const fn of this.listeners.get(ev.type) ?? []) {
				fn(ev);
			}
			return true;
		}
		getBoundingClientRect() {
			return { ...this.rect };
		}
		get firstChild() {
			return this.children[0] ?? null;
		}
		get childNodes() {
			return this.children;
		}
	}

	const shadowRoot = new MockEl('shadow-root');
	const container = new MockEl('div');
	container.attachShadow = () => shadowRoot;
	const hostDoc = {
		createElement: (tag) => new MockEl(tag),
		createElementNS: (_ns, tag) => new MockEl(tag),
		createTextNode: (text) => ({
			nodeType: 3,
			textContent: String(text),
			parentNode: null,
		}),
		createComment: (text) => ({
			nodeType: 8,
			textContent: String(text),
			parentNode: null,
		}),
		addEventListener() {},
		removeEventListener() {},
	};
	return { hostDoc, container, shadowRoot, MockEl };
}

describe('YouTube homepage, images/srcset, inner-scroll IO, and MSE video playback', () => {
	it('queues media_attach_ms arriving before CREATE_ELEMENT and preserves real MediaSource blob URL across SET_ATTR', () => {
		const { hostDoc, container } = makeMockHostDoc();
		const origMS = globalThis.MediaSource;
		const origCreateObj = URL.createObjectURL;
		const origRevokeObj = URL.revokeObjectURL;

		class FakeHostMediaSource {
			constructor() {
				this.readyState = 'open';
				this.duration = NaN;
				this.listeners = new Map();
				this.sourceBuffers = [];
			}
			addEventListener(t, fn) {
				if (!this.listeners.has(t)) this.listeners.set(t, new Set());
				this.listeners.get(t).add(fn);
			}
			removeEventListener(t, fn) {
				this.listeners.get(t)?.delete(fn);
			}
			addSourceBuffer(mime) {
				const sb = {
					mime,
					updating: false,
					mode: 'segments',
					timestampOffset: 0,
					appendWindowStart: 0,
					appendWindowEnd: Infinity,
					buffered: { length: 0, start: () => 0, end: () => 0 },
					listeners: new Map(),
					addEventListener(t, fn) {
						if (!this.listeners.has(t)) this.listeners.set(t, new Set());
						this.listeners.get(t).add(fn);
					},
					removeEventListener(t, fn) {
						this.listeners.get(t)?.delete(fn);
					},
					appendBuffer() {},
					remove() {},
					abort() {},
				};
				this.sourceBuffers.push(sb);
				return sb;
			}
		}

		let createdCount = 0;
		globalThis.MediaSource = FakeHostMediaSource;
		URL.createObjectURL = () =>
			`blob:https://host.example/real-ms-${++createdCount}`;
		URL.revokeObjectURL = () => {};

		try {
			const vp = new ViewportHost(container, {
				hostDocument: hostDoc,
				instanceId: 'yt-ms-test',
				baseUrl: 'https://www.youtube.com/watch?v=jNQXAC9IVRw',
			});

			// 1. Worker creates MediaSource and attaches it BEFORE CREATE_ELEMENT flushes.
			vp.handleMediaCommand({ type: 'ms_create', msId: 1 });
			vp.handleMediaCommand({ type: 'media_attach_ms', nodeId: 42, msId: 1 });

			// 2. Mutation batch arrives creating <video> and setting synthetic worker blob: URL.
			vp.enqueue([
				{ op: MUTATION_OP.CREATE_EL, nodeId: 42, tagName: 'video' },
				{
					op: MUTATION_OP.SET_ATTR,
					nodeId: 42,
					name: 'src',
					value: 'blob:https://www.youtube.com/ms-1',
				},
			]);
			vp.flush();

			const hostVideo = vp.getNode(42);
			assert.ok(hostVideo, 'host video element created');
			assert.equal(
				hostVideo.src,
				'blob:https://host.example/real-ms-1',
				'host video must keep the real host MediaSource blob URL instead of synthetic worker blob URL',
			);

			// 3. Removing src detaches MediaSource cleanly.
			vp.enqueue([{ op: MUTATION_OP.REMOVE_ATTR, nodeId: 42, name: 'src' }]);
			vp.flush();
			assert.equal(hostVideo.src, '');
			vp.dispose();
		} finally {
			globalThis.MediaSource = origMS;
			URL.createObjectURL = origCreateObj;
			URL.revokeObjectURL = origRevokeObj;
		}
	});

	it('forwards SourceBuffer props (mode, timestampOffset, appendWindow*), supports video.srcObject, and dedupes updatestart', () => {
		const doc = new VirtualDocument();
		const target = {};
		const domBridge = installWorkerDomGlobals(target, {
			doc,
			url: 'https://www.youtube.com/watch?v=jNQXAC9IVRw',
		});
		const sentCommands = [];
		const listeners = new Set();

		const mediaBridge = {
			sendMediaCommand(cmd) {
				sentCommands.push(cmd);
			},
			onMediaEvent(cb) {
				listeners.add(cb);
				return () => listeners.delete(cb);
			},
		};

		const gfx = installWorkerGraphicsMediaApis(target, {
			url: 'https://www.youtube.com/watch?v=jNQXAC9IVRw',
			origin: 'https://www.youtube.com',
			mediaBridge,
		});

		const ms = new target.MediaSource();
		const sb = ms.addSourceBuffer('video/mp4; codecs="avc1.4d401f"');

		sb.mode = 'sequence';
		sb.timestampOffset = 12.5;
		sb.appendWindowStart = 1.0;
		sb.appendWindowEnd = 45.0;

		const propCmds = sentCommands.filter((c) => c.type === 'ms_sb_prop');
		assert.equal(propCmds.length, 4);
		assert.deepEqual(
			propCmds.map((c) => [c.prop, c.value]),
			[
				['mode', 'sequence'],
				['timestampOffset', 12.5],
				['appendWindowStart', 1.0],
				['appendWindowEnd', 45.0],
			],
		);

		// Verify updatestart is emitted only once when host echoes updatestart.
		let updateStartCount = 0;
		sb.addEventListener('updatestart', () => {
			updateStartCount++;
		});
		sb.appendBuffer(new Uint8Array([1, 2, 3, 4]));
		assert.equal(updateStartCount, 1);
		for (const cb of listeners) {
			cb({ kind: 'sb', msId: ms._msId, sbId: sb._sbId, type: 'updatestart' });
			cb({
				kind: 'sb',
				msId: ms._msId,
				sbId: sb._sbId,
				type: 'updateend',
				buffered: [[0, 10]],
			});
		}
		assert.equal(
			updateStartCount,
			1,
			'host updatestart echo must not double-fire',
		);
		assert.equal(sb.updating, false);
		assert.equal(sb.buffered.length, 1);
		assert.equal(sb.buffered.end(0), 10);

		// Verify video.srcObject = ms sends media_attach_ms.
		const html = doc.createElement('html');
		const body = doc.createElement('body');
		html.appendChild(body);
		doc.appendChild(html);
		const video = target.document.createElement('video');
		body.appendChild(video);
		video.srcObject = ms;
		assert.equal(video.srcObject, ms);
		assert.ok(
			sentCommands.some(
				(c) =>
					c.type === 'media_attach_ms' &&
					c.nodeId === video.nodeId &&
					c.msId === ms._msId,
			),
			'video.srcObject = ms must send media_attach_ms',
		);
		gfx.dispose();
		domBridge.dispose();
	});

	it('updates descendant layout metrics when an inner scrollable container (nodeId > 0) scrolls', () => {
		const { hostDoc, container, shadowRoot } = makeMockHostDoc();
		const syncedBatches = [];
		const vp = new ViewportHost(container, {
			hostDocument: hostDoc,
			instanceId: 'yt-scroll-test',
			baseUrl: 'https://www.youtube.com/',
			onLayoutSync: (entries) => syncedBatches.push(entries),
		});

		vp.enqueue([
			{ op: MUTATION_OP.CREATE_EL, nodeId: 10, tagName: 'div' },
			{ op: MUTATION_OP.APPEND, parentId: 0, childId: 10 },
			{ op: MUTATION_OP.CREATE_EL, nodeId: 11, tagName: 'img' },
			{ op: MUTATION_OP.APPEND, parentId: 10, childId: 11 },
		]);
		vp.flush();

		const scroller = vp.getNode(10);
		const thumb = vp.getNode(11);
		scroller.rect = { x: 0, y: 0, left: 0, top: 0, width: 1200, height: 600 };
		thumb.rect = { x: 0, y: 1200, left: 0, top: 1200, width: 320, height: 180 };

		// Initial layout sync populated lastLayoutMetrics on flush() above.
		syncedBatches.length = 0;

		// Simulate inner container scroll moving the thumbnail into view.
		scroller.scrollTop = 900;
		thumb.rect = { x: 0, y: 300, left: 0, top: 300, width: 320, height: 180 };
		shadowRoot.dispatchEvent({
			type: 'scroll',
			target: scroller,
			stopPropagation() {},
		});

		const updatedThumb = syncedBatches
			.flat()
			.find((entry) => entry.nodeId === 11);
		assert.ok(
			updatedThumb,
			'scrolling inner container must emit updated layout metrics for descendant thumbnail',
		);
		assert.equal(updatedThumb.y, 300);
		vp.dispose();
	});

	it('loads srcset-only images in WorkerDomBridge and prioritizes up to 12 concurrent img blob fetches in ViewportHost', async () => {
		// 1x1 valid PNG bytes
		const PNG_1X1 = new Uint8Array([
			0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
			0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
			0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00,
			0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
			0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49,
			0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
		]);

		const fetchedUrls = [];
		const doc = new VirtualDocument();
		const target = {};
		const bridge = installWorkerDomGlobals(target, {
			doc,
			url: 'https://www.youtube.com/',
			binaryFetchFn: async (url) => {
				fetchedUrls.push(url);
				return {
					status: 200,
					url,
					headers: { 'content-type': 'image/png' },
					body: PNG_1X1,
				};
			},
		});

		const img = doc.createElement('img');
		const loaded = new Promise((resolve) => {
			img.addEventListener('load', () => resolve(true));
		});
		img.srcset =
			'https://yt3.ggpht.com/avatar=s88 1x, https://yt3.ggpht.com/avatar=s176 2x';
		await loaded;
		assert.equal(img.naturalWidth, 1);
		assert.equal(img.naturalHeight, 1);
		assert.equal(img.complete, true);
		assert.equal(fetchedUrls[0], 'https://yt3.ggpht.com/avatar=s88');
		bridge.dispose();

		// Verify ViewportHost prioritizes at least 8 simultaneous above-the-fold thumbnails.
		const { hostDoc, container } = makeMockHostDoc();
		const priorityFlags = [];
		const resolvers = [];
		const vp = new ViewportHost(container, {
			hostDocument: hostDoc,
			instanceId: 'yt-img-test',
			baseUrl: 'https://www.youtube.com/',
			loadAssetBlobUrl: (absUrl, highPriority) => {
				priorityFlags.push({ absUrl, highPriority: Boolean(highPriority) });
				return new Promise((resolve) =>
					resolvers.push(() => resolve('blob:ok')),
				);
			},
		});

		const batch = [];
		for (let i = 1; i <= 8; i++) {
			batch.push({ op: MUTATION_OP.CREATE_EL, nodeId: i, tagName: 'img' });
			batch.push({
				op: MUTATION_OP.SET_ATTR,
				nodeId: i,
				name: 'src',
				value: `https://i.ytimg.com/vi/vid${i}/hq720.jpg`,
			});
		}
		vp.enqueue(batch);
		vp.flush();

		assert.equal(priorityFlags.length, 8);
		assert.ok(
			priorityFlags.every((p) => p.highPriority === true),
			'all 8 initial above-the-fold YouTube thumbnails should be high-priority',
		);
		for (const r of resolvers) r();
		vp.dispose();
	});

	it('queues ms_add_sb and ms_append until sourceopen fires without dropping video chunks', () => {
		const origMs = globalThis.MediaSource;
		const origCreateObjUrl = URL.createObjectURL;
		const origRevokeObjUrl = URL.revokeObjectURL;
		const createdMs = [];
		const addedMimes = [];
		const appendedChunks = [];

		class FakeSourceBuffer {
			constructor(mime) {
				this.mime = mime;
				this.updating = false;
				this.buffered = { length: 0, start: () => 0, end: () => 0 };
				this.listeners = new Map();
			}
			addEventListener(type, fn) {
				if (!this.listeners.has(type)) this.listeners.set(type, new Set());
				this.listeners.get(type).add(fn);
			}
			removeEventListener(type, fn) {
				this.listeners.get(type)?.delete(fn);
			}
			appendBuffer(bytes) {
				appendedChunks.push({ mime: this.mime, bytes: Array.from(bytes) });
			}
		}

		class FakeMediaSource {
			constructor() {
				this.readyState = 'closed';
				this.duration = NaN;
				this.listeners = new Map();
				createdMs.push(this);
			}
			addEventListener(type, fn) {
				if (!this.listeners.has(type)) this.listeners.set(type, new Set());
				this.listeners.get(type).add(fn);
			}
			removeEventListener(type, fn) {
				this.listeners.get(type)?.delete(fn);
			}
			addSourceBuffer(mime) {
				if (this.readyState !== 'open') {
					throw new Error('InvalidStateError: MediaSource is not open');
				}
				addedMimes.push(mime);
				return new FakeSourceBuffer(mime);
			}
			endOfStream() {
				this.readyState = 'ended';
			}
			fireOpen() {
				this.readyState = 'open';
				for (const fn of this.listeners.get('sourceopen') ?? []) fn();
			}
		}

		globalThis.MediaSource = FakeMediaSource;
		URL.createObjectURL = () => 'blob:fake-ms';
		URL.revokeObjectURL = () => {};

		const { hostDoc, container } = makeMockHostDoc();
		const mediaEvents = [];
		const vp = new ViewportHost(container, {
			hostDocument: hostDoc,
			instanceId: 'yt-ms-queue-test',
			baseUrl: 'https://www.youtube.com/shorts',
			onMediaEvent: (ev) => mediaEvents.push(ev),
		});

		try {
			vp.handleMediaCommand({ type: 'ms_create', msId: 7 });
			const lastMs = createdMs[0];
			assert.ok(lastMs);
			assert.equal(lastMs.readyState, 'closed');

			vp.handleMediaCommand({
				type: 'ms_add_sb',
				msId: 7,
				sbId: 11,
				mimeType: 'video/webm; codecs="vp9"',
			});
			vp.handleMediaCommand({
				type: 'ms_append',
				sbId: 11,
				data: new Uint8Array([1, 2, 3, 4]),
			});
			vp.handleMediaCommand({
				type: 'ms_duration',
				msId: 7,
				duration: 42,
			});

			assert.equal(addedMimes.length, 0);
			assert.equal(appendedChunks.length, 0);
			assert.equal(
				mediaEvents.some((e) => e.type === 'error'),
				false,
				'must not emit InvalidStateError while closed',
			);

			lastMs.fireOpen();
			assert.deepEqual(addedMimes, ['video/webm; codecs="vp9"']);
			assert.deepEqual(appendedChunks, [
				{ mime: 'video/webm; codecs="vp9"', bytes: [1, 2, 3, 4] },
			]);
			assert.equal(lastMs.duration, 42);
			assert.equal(
				mediaEvents.some((e) => e.type === 'error'),
				false,
			);
		} finally {
			vp.dispose();
			globalThis.MediaSource = origMs;
			URL.createObjectURL = origCreateObjUrl;
			URL.revokeObjectURL = origRevokeObjUrl;
		}
	});

	it('does not discard dirtyLayoutNodeIds past 64 with syncLayoutActive and prioritizes dirty mediaNodeIds', () => {
		const { hostDoc, container } = makeMockHostDoc();
		const syncedIds = [];
		const scheduledFrames = [];
		const vp = new ViewportHost(container, {
			hostDocument: hostDoc,
			instanceId: 'yt-layout-budget-test',
			baseUrl: 'https://www.youtube.com/shorts',
			onLayoutSync: (entries) => {
				for (const e of entries) syncedIds.push(e.nodeId);
			},
			scheduleFrame: (cb) => {
				scheduledFrames.push(cb);
				return scheduledFrames.length;
			},
			cancelFrame: () => {},
		});

		try {
			vp.setSyncLayoutActive(true);
			const batch = [];
			for (let i = 1; i <= 80; i++) {
				batch.push({ op: MUTATION_OP.CREATE_EL, nodeId: i, tagName: 'div' });
				batch.push({ op: MUTATION_OP.APPEND, parentId: 0, childId: i });
			}
			// Media element added at nodeId 81 (well past the 64 eager budget)
			batch.push({ op: MUTATION_OP.CREATE_EL, nodeId: 81, tagName: 'video' });
			batch.push({ op: MUTATION_OP.APPEND, parentId: 80, childId: 81 });
			vp.enqueue(batch);
			vp.flush();
			vp.handleMediaCommand({ type: 'media_play', nodeId: 81 });
			// Advance past the initial mount frame so the style batch runs as a fresh frame.
			while (scheduledFrames.length > 0) {
				scheduledFrames.shift()();
			}

			// Dirty all 80 divs + the video element with updated rects so lastLayoutMetrics emits.
			syncedIds.length = 0;
			const styleBatch = [];
			for (let i = 1; i <= 81; i++) {
				vp.getNode(i).rect = {
					x: 0,
					y: i,
					left: 0,
					top: i,
					width: 320,
					height: 180,
				};
			}
			for (let i = 1; i <= 80; i++) {
				styleBatch.push({
					op: MUTATION_OP.SET_STYLE,
					nodeId: i,
					name: 'opacity',
					value: '1',
				});
			}
			styleBatch.push({
				op: MUTATION_OP.SET_STYLE,
				nodeId: 81,
				name: 'opacity',
				value: '1',
			});
			vp.enqueue(styleBatch);
			vp.flush();

			assert.ok(
				syncedIds.includes(81),
				'dirty media nodeId 81 must be measured in the first frame',
			);
			assert.ok(
				syncedIds.includes(80),
				'direct parent container 80 of dirty media node must be prioritized',
			);
			assert.ok(
				syncedIds.length < 81,
				'first frame must stay bounded by per-frame budget',
			);

			// Drain deferred animation frames and confirm zero dirty nodes were lost.
			let safety = 0;
			while (scheduledFrames.length > 0 && safety++ < 10) {
				const cb = scheduledFrames.shift();
				cb();
			}
			const seen = new Set(syncedIds);
			for (let i = 1; i <= 81; i++) {
				assert.ok(seen.has(i), `nodeId ${i} must not be dropped past #64`);
			}
		} finally {
			vp.dispose();
		}
	});

	it('resumes playing video after DOM reparenting and leaves paused video paused', () => {
		const { hostDoc, container } = makeMockHostDoc();
		const vp = new ViewportHost(container, {
			hostDocument: hostDoc,
			instanceId: 'yt-reparent-test',
			baseUrl: 'https://www.youtube.com/shorts',
		});

		try {
			vp.enqueue([
				{ op: MUTATION_OP.CREATE_EL, nodeId: 1, tagName: 'div' },
				{ op: MUTATION_OP.CREATE_EL, nodeId: 2, tagName: 'div' },
				{ op: MUTATION_OP.CREATE_EL, nodeId: 3, tagName: 'div' },
				{ op: MUTATION_OP.CREATE_EL, nodeId: 4, tagName: 'video' },
				{ op: MUTATION_OP.CREATE_EL, nodeId: 5, tagName: 'video' },
				{ op: MUTATION_OP.APPEND, parentId: 0, childId: 1 },
				{ op: MUTATION_OP.APPEND, parentId: 0, childId: 2 },
				{ op: MUTATION_OP.APPEND, parentId: 1, childId: 3 },
				{ op: MUTATION_OP.APPEND, parentId: 3, childId: 4 },
				{ op: MUTATION_OP.APPEND, parentId: 1, childId: 5 },
			]);
			vp.flush();

			const playingVideo = vp.getNode(4);
			const pausedVideo = vp.getNode(5);
			let playingCalls = 0;
			let pausedCalls = 0;
			playingVideo.paused = false;
			playingVideo.ended = false;
			playingVideo.play = () => {
				playingCalls++;
				return Promise.resolve();
			};
			pausedVideo.paused = true;
			pausedVideo.ended = false;
			pausedVideo.play = () => {
				pausedCalls++;
				return Promise.resolve();
			};

			vp.handleMediaCommand({ type: 'media_play', nodeId: 4 });
			vp.handleMediaCommand({ type: 'media_play', nodeId: 5 });
			playingCalls = 0;
			pausedCalls = 0;

			// Reparent wrapper div #3 (containing playing video #4) into #2
			vp.enqueue([{ op: MUTATION_OP.APPEND, parentId: 2, childId: 3 }]);
			vp.flush();
			assert.equal(playingCalls, 1);
			assert.equal(pausedCalls, 0);

			// Reparent paused video #5 directly via INSERT_BEFORE into #2
			vp.enqueue([
				{ op: MUTATION_OP.INSERT_BEFORE, parentId: 2, childId: 5, refId: 3 },
			]);
			vp.flush();
			assert.equal(pausedCalls, 0);
		} finally {
			vp.dispose();
		}
	});
});
