import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const bundlePath = `${outDir}w17-worker-fanout-nav-bundle.mjs`;

await esbuild.build({
	stdin: {
		contents: `
			export {
				WorkerPool,
				defaultMaxWorkers,
				defaultMaxIdleWorkers,
			} from './src/vdom/WorkerPool.ts';
			export {
				ShadowFrame,
				resolveMaxConcurrentAssetFetches,
			} from './src/vdom/ShadowFrame.ts';
			export {
				resolveMaxHighPriorityImageFetches,
			} from './src/vdom/ViewportHost.ts';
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
	WorkerPool,
	defaultMaxWorkers,
	defaultMaxIdleWorkers,
	ShadowFrame,
	resolveMaxConcurrentAssetFetches,
	resolveMaxHighPriorityImageFetches,
} = await import(pathToFileURL(bundlePath).href);

function withNavigator(props, fn) {
	const desc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
	Object.defineProperty(globalThis, 'navigator', {
		value: props,
		configurable: true,
		writable: true,
	});
	try {
		return fn();
	} finally {
		if (desc) {
			Object.defineProperty(globalThis, 'navigator', desc);
		} else {
			delete globalThis.navigator;
		}
	}
}

function makeFakeElement(tagName = 'div', ownerDocument = null) {
	const attrs = new Map();
	const children = [];
	let shadowRoot = null;
	let textContentValue = '';
	const el = {
		nodeType: 1,
		tagName: tagName.toUpperCase(),
		localName: tagName.toLowerCase(),
		nodeName: tagName.toUpperCase(),
		children,
		childNodes: children,
		style: {
			cssText: '',
			setProperty() {},
			removeProperty() {},
			getPropertyValue() {
				return '';
			},
		},
		dataset: {},
		ownerDocument,
		parentNode: null,
		isConnected: true,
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
			children.push(child);
			child.parentNode = el;
			return child;
		},
		removeChild(child) {
			const idx = children.indexOf(child);
			if (idx >= 0) children.splice(idx, 1);
			child.parentNode = null;
			return child;
		},
		insertBefore(child, ref) {
			const idx = ref ? children.indexOf(ref) : -1;
			if (idx >= 0) {
				children.splice(idx, 0, child);
			} else {
				children.push(child);
			}
			child.parentNode = el;
			return child;
		},
		attachShadow() {
			shadowRoot = makeFakeElement('#shadow-root', ownerDocument);
			shadowRoot.nodeType = 11;
			shadowRoot.mode = 'closed';
			shadowRoot.host = el;
			shadowRoot.adoptedStyleSheets = [];
			return shadowRoot;
		},
		addEventListener() {},
		removeEventListener() {},
		getBoundingClientRect() {
			return { x: 0, y: 0, left: 0, top: 0, width: 1280, height: 720 };
		},
		get shadowRoot() {
			return shadowRoot;
		},
		get firstChild() {
			return children[0] ?? null;
		},
		get textContent() {
			return textContentValue;
		},
		set textContent(v) {
			textContentValue = String(v ?? '');
			children.length = 0;
		},
	};
	return el;
}

function makeFakeHostContainer() {
	const hostDocument = {
		nodeType: 9,
		head: null,
		body: null,
		documentElement: null,
		adoptedStyleSheets: [],
		createElement(tag) {
			return makeFakeElement(tag, hostDocument);
		},
		createElementNS(_ns, tag) {
			return makeFakeElement(tag, hostDocument);
		},
		createTextNode(text) {
			return { nodeType: 3, textContent: String(text ?? ''), parentNode: null };
		},
		createComment(text) {
			return { nodeType: 8, textContent: String(text ?? ''), parentNode: null };
		},
		createDocumentFragment() {
			const frag = makeFakeElement('#document-fragment', hostDocument);
			frag.nodeType = 11;
			return frag;
		},
		addEventListener() {},
		removeEventListener() {},
	};
	hostDocument.documentElement = makeFakeElement('html', hostDocument);
	hostDocument.head = makeFakeElement('head', hostDocument);
	hostDocument.body = makeFakeElement('body', hostDocument);
	const container = makeFakeElement('div', hostDocument);
	return { container, hostDocument };
}

describe('w17 host-limit worker fan-out', () => {
	test('defaultMaxWorkers scales with hardwareConcurrency beyond 4 and caps at 32', () => {
		withNavigator({ hardwareConcurrency: 2 }, () => {
			assert.equal(defaultMaxWorkers(), 4);
		});
		withNavigator({ hardwareConcurrency: 8 }, () => {
			assert.equal(defaultMaxWorkers(), 8);
		});
		withNavigator({ hardwareConcurrency: 16, deviceMemory: 8 }, () => {
			assert.equal(defaultMaxWorkers(), 16);
		});
		withNavigator({ hardwareConcurrency: 64, deviceMemory: 32 }, () => {
			assert.equal(defaultMaxWorkers(), 32);
		});
	});

	test('defaultMaxWorkers applies lower cap only when deviceMemory <= 2', () => {
		withNavigator({ hardwareConcurrency: 16, deviceMemory: 2 }, () => {
			assert.equal(defaultMaxWorkers(), 2);
		});
		withNavigator({ hardwareConcurrency: 1, deviceMemory: 1 }, () => {
			assert.equal(defaultMaxWorkers(), 1);
		});
		withNavigator({ hardwareConcurrency: 16, deviceMemory: 4 }, () => {
			assert.equal(defaultMaxWorkers(), 16);
		});
	});

	test('defaultMaxIdleWorkers scales between 2 and 4 based on cores', () => {
		withNavigator({ hardwareConcurrency: 4 }, () => {
			assert.equal(defaultMaxIdleWorkers(), 2);
		});
		withNavigator({ hardwareConcurrency: 8 }, () => {
			assert.equal(defaultMaxIdleWorkers(), 2);
		});
		withNavigator({ hardwareConcurrency: 12 }, () => {
			assert.equal(defaultMaxIdleWorkers(), 3);
		});
		withNavigator({ hardwareConcurrency: 16 }, () => {
			assert.equal(defaultMaxIdleWorkers(), 4);
		});
		withNavigator({ hardwareConcurrency: 64 }, () => {
			assert.equal(defaultMaxIdleWorkers(), 4);
		});
	});

	test('WorkerPool explicit maxActiveWorkers and maxIdleWorkers override host defaults', () => {
		withNavigator({ hardwareConcurrency: 32, deviceMemory: 64 }, () => {
			const defaultPool = new WorkerPool();
			assert.equal(defaultPool.maxActiveWorkers, 32);
			assert.equal(defaultPool.maxIdleWorkers, 4);
			defaultPool.dispose();

			const customPool = new WorkerPool({
				maxActiveWorkers: 3,
				maxIdleWorkers: 1,
			});
			assert.equal(customPool.maxActiveWorkers, 3);
			assert.equal(customPool.maxIdleWorkers, 1);
			customPool.dispose();

			const zeroIdlePool = new WorkerPool({
				maxActiveWorkers: 2,
				maxIdleWorkers: 0,
			});
			assert.equal(zeroIdlePool.maxActiveWorkers, 2);
			assert.equal(zeroIdlePool.maxIdleWorkers, 0);
			zeroIdlePool.dispose();
		});
	});
});

describe('w17 asset concurrency and navigation decongestion', () => {
	test('resolveMaxConcurrentAssetFetches scales cleanly between 24 and 64', () => {
		withNavigator({ hardwareConcurrency: 2 }, () => {
			assert.equal(resolveMaxConcurrentAssetFetches(), 24);
		});
		withNavigator({ hardwareConcurrency: 8 }, () => {
			assert.equal(resolveMaxConcurrentAssetFetches(), 32);
		});
		withNavigator({ hardwareConcurrency: 16 }, () => {
			assert.equal(resolveMaxConcurrentAssetFetches(), 64);
		});
		withNavigator({ hardwareConcurrency: 64 }, () => {
			assert.equal(resolveMaxConcurrentAssetFetches(), 64);
		});
	});

	test('resolveMaxHighPriorityImageFetches scales cleanly between 16 and 48', () => {
		withNavigator({ hardwareConcurrency: 2 }, () => {
			assert.equal(resolveMaxHighPriorityImageFetches(), 16);
		});
		withNavigator({ hardwareConcurrency: 8 }, () => {
			assert.equal(resolveMaxHighPriorityImageFetches(), 24);
		});
		withNavigator({ hardwareConcurrency: 16 }, () => {
			assert.equal(resolveMaxHighPriorityImageFetches(), 48);
		});
		withNavigator({ hardwareConcurrency: 64 }, () => {
			assert.equal(resolveMaxHighPriorityImageFetches(), 48);
		});
	});

	test('ShadowFrame.navigate() cancels stale high/normal asset queues and aborts in-flight controllers', async () => {
		const { container, hostDocument } = makeFakeHostContainer();
		const frame = new ShadowFrame(container, {
			hostDocument,
			fetchHtml: async (url) => ({
				html: `<!doctype html><html><body>${url}</body></html>`,
				url,
			}),
		});
		try {
			const cancelled = [];
			const staleAbortController = new AbortController();
			frame.inflightAssetAbortControllers.add(staleAbortController);
			frame.highPriorityAssetQueue.push({
				gen: frame.blobCacheGen,
				run() {},
				cancel() {
					cancelled.push('high');
				},
			});
			frame.normalAssetQueue.push({
				gen: frame.blobCacheGen,
				run() {},
				cancel() {
					cancelled.push('normal');
				},
			});

			await frame.navigate('https://example.com/next');

			assert.deepEqual(cancelled, ['high', 'normal']);
			assert.equal(frame.highPriorityAssetQueue.length, 0);
			assert.equal(frame.normalAssetQueue.length, 0);
			assert.equal(staleAbortController.signal.aborted, true);
			assert.equal(frame.inflightAssetAbortControllers.size, 0);
		} finally {
			frame.dispose();
		}
	});

	test('high-priority asset queue preempts normal-priority entries when draining', () => {
		const { container, hostDocument } = makeFakeHostContainer();
		const frame = new ShadowFrame(container, {
			hostDocument,
			fetchHtml: async (url) => ({ html: '<!doctype html>', url }),
		});
		try {
			const order = [];
			frame.normalAssetQueue.push(
				{
					gen: frame.blobCacheGen,
					run() {
						order.push('normal-1');
					},
					cancel() {},
				},
				{
					gen: frame.blobCacheGen,
					run() {
						order.push('normal-2');
					},
					cancel() {},
				},
			);
			frame.highPriorityAssetQueue.push({
				gen: frame.blobCacheGen,
				run() {
					order.push('high-1');
				},
				cancel() {},
			});

			frame.drainAssetFetchQueue();

			assert.deepEqual(order, ['high-1', 'normal-1', 'normal-2']);
		} finally {
			frame.dispose();
		}
	});
});
