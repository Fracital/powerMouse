import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });

const bundlePath = `${outDir}wave8-events-and-url-bundle.mjs`;

await esbuild.build({
	stdin: {
		contents: `
			export * from './src/vdom/index.ts';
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

const vdom = await import(pathToFileURL(bundlePath).href);
const { ViewportHost, VirtualDocument, installWorkerDomGlobals } = vdom;

function createMockHostNode(tagName, nodeType = 1) {
	const attrs = new Map();
	const listeners = new Map();
	const styleMap = new Map();
	const node = {
		nodeType,
		tagName: tagName.toUpperCase(),
		localName: tagName.toLowerCase(),
		nodeName: tagName.toUpperCase(),
		namespaceURI: 'http://www.w3.org/1999/xhtml',
		parentNode: null,
		childNodes: [],
		children: [],
		isConnected: true,
		scrollLeft: 0,
		scrollTop: 0,
		offsetLeft: 0,
		offsetTop: 0,
		offsetParent: null,
		src: '',
		style: {
			setProperty(k, v) {
				styleMap.set(k, v);
			},
			getPropertyValue(k) {
				return styleMap.get(k) ?? '';
			},
			removeProperty(k) {
				styleMap.delete(k);
			},
		},
		setAttribute(k, v) {
			attrs.set(String(k), String(v));
		},
		getAttribute(k) {
			return attrs.get(String(k)) ?? null;
		},
		hasAttribute(k) {
			return attrs.has(String(k));
		},
		removeAttribute(k) {
			attrs.delete(String(k));
		},
		appendChild(child) {
			child.parentNode = node;
			node.childNodes.push(child);
			if (child.nodeType === 1) node.children.push(child);
			return child;
		},
		removeChild(child) {
			node.childNodes = node.childNodes.filter((c) => c !== child);
			node.children = node.children.filter((c) => c !== child);
			child.parentNode = null;
			return child;
		},
		insertBefore(child, ref) {
			if (!ref) return node.appendChild(child);
			const idx = node.childNodes.indexOf(ref);
			child.parentNode = node;
			if (idx >= 0) node.childNodes.splice(idx, 0, child);
			else node.childNodes.push(child);
			if (child.nodeType === 1 && !node.children.includes(child)) {
				node.children.push(child);
			}
			return child;
		},
		addEventListener(type, fn, opts) {
			const list = listeners.get(type) ?? [];
			list.push({ fn, capture: Boolean(opts?.capture ?? opts) });
			listeners.set(type, list);
		},
		removeEventListener(type, fn) {
			const list = listeners.get(type);
			if (!list) return;
			listeners.set(
				type,
				list.filter((e) => e.fn !== fn),
			);
		},
		getBoundingClientRect() {
			return {
				x: 10,
				y: 20,
				left: 10,
				top: 20,
				right: 170,
				bottom: 100,
				width: 160,
				height: 80,
			};
		},
		_listeners: listeners,
		_attrs: attrs,
	};
	return node;
}

function createMockViewportEnv(options = {}) {
	const shadowRoot = createMockHostNode('#shadow-root', 11);
	const hostEl = createMockHostNode('div', 1);
	hostEl.attachShadow = () => shadowRoot;
	const hostDoc = createMockHostNode('#document', 9);
	hostDoc.body = createMockHostNode('body', 1);
	hostDoc.documentElement = createMockHostNode('html', 1);
	hostDoc.activeElement = null;
	hostDoc.pointerLockElement = null;
	hostDoc.fullscreenElement = null;
	hostDoc.createElement = (tag) => createMockHostNode(tag, 1);
	hostDoc.createElementNS = (_ns, tag) => createMockHostNode(tag, 1);
	hostDoc.createTextNode = (text) => ({
		...createMockHostNode('#text', 3),
		nodeValue: text,
		textContent: text,
	});
	hostDoc.createComment = (text) => ({
		...createMockHostNode('#comment', 8),
		nodeValue: text,
		textContent: text,
	});
	hostDoc.createDocumentFragment = () => createMockHostNode('#fragment', 11);
	hostDoc.appendChild(hostDoc.documentElement);
	hostDoc.documentElement.appendChild(hostDoc.body);
	hostDoc.body.appendChild(hostEl);

	const forwardedEvents = [];
	const layoutUpdates = [];
	hostEl.ownerDocument = hostDoc;
	const host = new ViewportHost(hostEl, {
		instanceId: 'test-wave8',
		baseUrl: 'https://www.youtube.com/shorts/abc123',
		onEvent(ev) {
			forwardedEvents.push(ev);
		},
		onLayoutSync(entries) {
			layoutUpdates.push(entries);
		},
		...options,
	});
	return { host, hostEl, hostDoc, shadowRoot, forwardedEvents, layoutUpdates };
}

describe('Wave 8: onUrlChange wiring in installWorkerDomGlobals', () => {
	test('navigation.navigate propagates URL updates through updateUrlState to options.onUrlChange', () => {
		const doc = new VirtualDocument({
			url: 'https://www.youtube.com/shorts/first',
		});
		const html = doc.createElement('html');
		const body = doc.createElement('body');
		html.appendChild(body);
		doc.appendChild(html);

		const target = {};
		const urlChanges = [];
		installWorkerDomGlobals(target, {
			doc,
			url: 'https://www.youtube.com/shorts/first',
			onUrlChange(nextUrl, meta) {
				urlChanges.push({ nextUrl, meta });
			},
		});

		assert.ok(target.navigation, 'navigation API should be installed');
		target.navigation.navigate('https://www.youtube.com/shorts/second', {
			history: 'push',
		});
		assert.equal(target.location.href, 'https://www.youtube.com/shorts/second');
		assert.equal(urlChanges.length, 1);
		assert.equal(
			urlChanges[0].nextUrl,
			'https://www.youtube.com/shorts/second',
		);

		target.navigation.navigate('https://www.youtube.com/shorts/third', {
			history: 'replace',
		});
		assert.equal(target.location.href, 'https://www.youtube.com/shorts/third');
		assert.equal(urlChanges.length, 2);
		assert.equal(urlChanges[1].nextUrl, 'https://www.youtube.com/shorts/third');
		assert.equal(urlChanges[1].meta?.replace, true);
	});
});

describe('Wave 8: media_set_prop src blob guard', () => {
	test('ignores non-host-owned worker blob: URLs and preserves nodeAttachedMs', () => {
		const { host } = createMockViewportEnv();
		const videoEl = createMockHostNode('video', 1);
		videoEl.src = 'blob:https://host.example/real-mse';
		host.nodes.set(42, videoEl);
		host.nodeIds.set(videoEl, 42);
		host.nodeAttachedMs.set(42, 1);

		host.handleMediaCommand({
			op: 'media_set_prop',
			nodeId: 42,
			prop: 'src',
			value: 'blob:https://www.youtube.com/worker-revoked-blob',
		});

		assert.equal(
			host.nodeAttachedMs.has(42),
			true,
			'nodeAttachedMs must not be cleared by a worker blob: URL',
		);
		assert.equal(
			videoEl.src,
			'blob:https://host.example/real-mse',
			'host MediaSource blob URL must not be overwritten',
		);

		// Also verify non-host-owned blob URL is ignored even without nodeAttachedMs.
		const videoEl2 = createMockHostNode('video', 1);
		videoEl2.src = 'blob:https://host.example/existing';
		host.nodes.set(43, videoEl2);
		host.nodeIds.set(videoEl2, 43);

		host.handleMediaCommand({
			op: 'media_set_prop',
			nodeId: 43,
			prop: 'src',
			value: 'blob:https://www.youtube.com/synthetic-worker-blob',
		});

		assert.equal(
			videoEl2.src,
			'blob:https://host.example/existing',
			'non-host-owned worker blob: URL must be ignored on media_set_prop',
		);

		host.dispose();
	});
});

describe('Wave 8: MouseEvent.which forwarding', () => {
	test('ViewportHost forwards rawEvent.which in buildForwardedPointerEvent', () => {
		const { host } = createMockViewportEnv();
		const forwarded = host.buildForwardedPointerEvent('mousedown', 7, {
			bubbles: true,
			cancelable: true,
			button: 2,
			buttons: 2,
			which: 3,
			clientX: 40,
			clientY: 50,
		});
		assert.equal(forwarded.button, 2);
		assert.equal(forwarded.buttons, 2);
		assert.equal(forwarded.which, 3);
		host.dispose();
	});

	test('ViewportHost forwards rawEvent.which in handleShadowEvent fallback', () => {
		const { host, forwardedEvents } = createMockViewportEnv();
		const btn = createMockHostNode('button', 1);
		host.nodes.set(9, btn);
		host.nodeIds.set(btn, 9);
		host.handleShadowEvent('auxclick', {
			bubbles: true,
			cancelable: true,
			button: 1,
			buttons: 4,
			which: 2,
			clientX: 15,
			clientY: 25,
			composedPath: () => [btn, host.shadowRoot, host.hostEl],
		});
		assert.equal(forwardedEvents.length, 1);
		assert.equal(forwardedEvents[0].which, 2);
		assert.equal(forwardedEvents[0].button, 1);
		host.dispose();
	});

	test('WorkerDomBridge dispatches explicit which and falls back to button + 1', () => {
		const doc = new VirtualDocument({ url: 'https://example.com/' });
		const html = doc.createElement('html');
		const body = doc.createElement('body');
		const btn = doc.createElement('button');
		body.appendChild(btn);
		html.appendChild(body);
		doc.appendChild(html);

		const received = [];
		btn.addEventListener('mousedown', (ev) => {
			received.push({ button: ev.button, which: ev.which });
		});

		const bridge = installWorkerDomGlobals(
			{},
			{ doc, url: 'https://example.com/' },
		);
		bridge.handleForwardedEvent({
			type: 'mousedown',
			nodeId: btn.nodeId,
			bubbles: true,
			cancelable: true,
			button: 2,
			buttons: 2,
			which: 3,
		});
		bridge.handleForwardedEvent({
			type: 'mousedown',
			nodeId: btn.nodeId,
			bubbles: true,
			cancelable: true,
			button: 0,
			buttons: 1,
		});

		assert.deepEqual(received, [
			{ button: 2, which: 3 },
			{ button: 0, which: 1 },
		]);
	});

	test('vdomWorker.ts forwards which in WIRE_OP.EVENT and buildTrustedDomEvent', () => {
		const src = readFileSync(`${root}src/vdom/vdomWorker.ts`, 'utf8');
		assert.match(
			src,
			/which:\s*typeof data\.which === 'number' \? data\.which : undefined/,
		);
		assert.match(
			src,
			/const which =\s*typeof ev\.which === 'number'[\s\S]*?\? ev\.button \+ 1\s*: 0;/,
		);
	});
});

describe('Wave 8: handleHostDocumentPointerEvent shadow-origin retargeting', () => {
	test('lets handleShadowEvent dispatch mouseup/pointerup with real composedPath target when no pointer capture is active', () => {
		const { host, shadowRoot, hostEl, forwardedEvents } =
			createMockViewportEnv();
		const dragStartEl = createMockHostNode('div', 1);
		const gearBtn = createMockHostNode('button', 1);
		host.nodes.set(10, dragStartEl);
		host.nodeIds.set(dragStartEl, 10);
		host.nodes.set(20, gearBtn);
		host.nodeIds.set(gearBtn, 20);

		host.activeMouseDrag = true;
		host.activeDragNodeId = 10;

		const upEvent = {
			bubbles: true,
			cancelable: true,
			pointerId: 1,
			button: 0,
			buttons: 0,
			which: 1,
			clientX: 120,
			clientY: 40,
			composedPath: () => [gearBtn, shadowRoot, hostEl],
		};

		host.handleHostDocumentPointerEvent('pointerup', upEvent);
		assert.equal(
			forwardedEvents.length,
			0,
			'host document handler must defer shadow-origin pointerup without capture',
		);

		host.handleShadowEvent('pointerup', upEvent);
		assert.equal(forwardedEvents.length, 1);
		assert.equal(forwardedEvents[0].nodeId, 20);
		assert.equal(forwardedEvents[0].which, 1);
		host.dispose();
	});

	test('still routes pointerup to captured nodeId when active pointer capture exists', () => {
		const { host, shadowRoot, hostEl, forwardedEvents } =
			createMockViewportEnv();
		const capturedEl = createMockHostNode('div', 1);
		const otherEl = createMockHostNode('button', 1);
		host.nodes.set(10, capturedEl);
		host.nodeIds.set(capturedEl, 10);
		host.nodes.set(20, otherEl);
		host.nodeIds.set(otherEl, 20);

		host.activeMouseDrag = true;
		host.activeDragNodeId = 10;
		host.activeCapturedPointers.set(5, 10);

		const upEvent = {
			bubbles: true,
			cancelable: true,
			pointerId: 5,
			button: 0,
			buttons: 0,
			which: 1,
			composedPath: () => [otherEl, shadowRoot, hostEl],
		};

		host.handleHostDocumentPointerEvent('pointerup', upEvent);
		assert.equal(forwardedEvents.length, 1);
		assert.equal(forwardedEvents[0].nodeId, 10);
		host.dispose();
	});
});

describe('Wave 8: applyPopoverCommand flushes layout sync on showPopover', () => {
	test('measures and emits popover rects when open=true', () => {
		const { host, layoutUpdates } = createMockViewportEnv();
		const popoverEl = createMockHostNode('div', 1);
		const menuItem = createMockHostNode('div', 1);
		popoverEl.appendChild(menuItem);
		host.rootEl.appendChild(popoverEl);
		let showCalled = 0;
		popoverEl.showPopover = () => {
			showCalled += 1;
		};
		popoverEl.hidePopover = () => {};
		host.nodes.set(50, popoverEl);
		host.nodeIds.set(popoverEl, 50);
		host.nodes.set(51, menuItem);
		host.nodeIds.set(menuItem, 51);

		host.applyPopoverCommand(50, true);
		assert.equal(showCalled, 1);
		assert.ok(
			layoutUpdates.length >= 1,
			'applyPopoverCommand(true) should flush layout sync',
		);
		const allEntries = layoutUpdates.flat();
		const popoverEntry = allEntries.find((e) => e.nodeId === 50);
		assert.ok(popoverEntry, 'popover node should be measured on show');
		assert.equal(popoverEntry.width, 160);
		assert.equal(popoverEntry.height, 80);
		host.dispose();
	});
});
