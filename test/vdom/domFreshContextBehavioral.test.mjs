import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleFreshContext() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export * from './src/inject/dom/freshContext.ts';
				export { appliedCalls } from './src/inject/dom/modules/DOMHooks';
			`,
			resolveDir: repoRoot,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-fc-deps',
				setup(build) {
					build.onResolve({ filter: /DOMHooks$/ }, () => ({
						path: 'stub-dh',
						namespace: 'stub-dh',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-dh' }, () => ({
						contents: `
							export const appliedCalls = [];
							export function appliedAttribute(el, name, val) {
								appliedCalls.push({ el, name, val });
							}
						`,
						loader: 'js',
					}));
					build.onResolve({ filter: /MutationObserver$/ }, () => ({
						path: 'stub-mo',
						namespace: 'stub-mo',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-mo' }, () => ({
						contents: `export const hiddenMutation = (fn) => fn();`,
						loader: 'js',
					}));
				},
			},
		],
	});
	return result.outputFiles[0].text;
}

async function withFakeDOM(fn) {
	const keys = [
		'Node',
		'Element',
		'Document',
		'HTMLFormElement',
		'HTMLIFrameElement',
		'HTMLFrameElement',
	];
	const saved = Object.fromEntries(
		keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]),
	);

	class FakeNode {
		get parentNode() {
			return this._parent ?? null;
		}
		get nextSibling() {
			return this._next ?? null;
		}
		get ownerDocument() {
			return this._doc ?? null;
		}
		get isConnected() {
			return Boolean(this._connected);
		}
		insertBefore(el, ref) {
			const idx = ref ? this._children.indexOf(ref) : -1;
			if (idx === -1) this._children.push(el);
			else this._children.splice(idx, 0, el);
			el._parent = this;
			el._connected = true;
			return el;
		}
		removeChild(el) {
			const idx = this._children.indexOf(el);
			if (idx !== -1) this._children.splice(idx, 1);
			el._parent = null;
			el._connected = false;
			return el;
		}
		appendChild(el) {
			return this.insertBefore(el, null);
		}
	}
	class FakeElement extends FakeNode {
		getAttribute(n) {
			return Object.prototype.hasOwnProperty.call(this._attrs, n)
				? this._attrs[n]
				: null;
		}
		setAttribute(n, v) {
			this._attrs[n] = v;
		}
		removeAttribute(n) {
			delete this._attrs[n];
		}
		hasAttribute(n) {
			return Object.prototype.hasOwnProperty.call(this._attrs, n);
		}
	}
	class FakeDocument extends FakeNode {
		createElement(tag) {
			const el = new FakeElement();
			el.nodeName = tag.toUpperCase();
			el._attrs = {};
			el._children = [];
			el._doc = this;
			return el;
		}
	}
	class FakeForm extends FakeElement {
		submit() {}
	}
	class FakeIFrame extends FakeElement {
		get contentWindow() {
			return this._win ?? null;
		}
	}
	class FakeFrame extends FakeElement {
		get contentWindow() {
			return this._frameWin ?? null;
		}
	}

	const classes = {
		Node: FakeNode,
		Element: FakeElement,
		Document: FakeDocument,
		HTMLFormElement: FakeForm,
		HTMLIFrameElement: FakeIFrame,
		HTMLFrameElement: FakeFrame,
	};
	for (const [k, v] of Object.entries(classes)) {
		Object.defineProperty(globalThis, k, { configurable: true, value: v });
	}

	try {
		const code = await bundleFreshContext();
		const mod = await import(
			`data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`
		);
		await fn({
			mod,
			FakeNode,
			FakeElement,
			FakeDocument,
			FakeIFrame,
			FakeFrame,
		});
	} finally {
		for (const [k, desc] of Object.entries(saved)) {
			if (desc) Object.defineProperty(globalThis, k, desc);
			else delete globalThis[k];
		}
	}
}

test('frameWindow and safeDeref handle FRAME, IFRAME, and throwing WeakRef', async () => {
	await withFakeDOM(({ mod, FakeIFrame, FakeFrame }) => {
		const iframe = new FakeIFrame();
		iframe.nodeName = 'IFRAME';
		iframe._win = { kind: 'iframe-win' };
		assert.equal(mod.frameWindow(iframe), iframe._win);

		const frame = new FakeFrame();
		frame.nodeName = 'FRAME';
		frame._frameWin = { kind: 'frame-win' };
		assert.equal(mod.frameWindow(frame), frame._frameWin);

		const obj = { ok: 1 };
		assert.equal(mod.safeDeref(new WeakRef(obj)), obj);
		assert.equal(mod.safeDeref(undefined), undefined);
		assert.equal(
			mod.safeDeref({
				deref() {
					throw new Error('cross-realm');
				},
			}),
			undefined,
		);
	});
});

test('recordFresh, frameDestination, forgetDestination, and frameOfHeld track live frame swaps', async () => {
	await withFakeDOM(({ mod, FakeIFrame }) => {
		const client = { groupClient: {} };
		const iframe = new FakeIFrame();
		iframe.nodeName = 'IFRAME';
		iframe.src = 'https://initial.test/';
		iframe._connected = true;

		let focused = 0;
		let blurred = 0;
		const newWin = {
			closed: false,
			length: 3,
			focus() {
				focused++;
			},
			blur() {
				blurred++;
			},
		};
		iframe._win = newWin;

		const oldWin = {
			focus() {},
			blur() {},
		};
		Object.defineProperty(oldWin, 'closed', {
			configurable: true,
			get: () => false,
		});
		Object.defineProperty(oldWin, 'length', {
			configurable: true,
			get: () => 0,
		});

		const wrap = (_native, hook) =>
			function (...args) {
				return hook(args);
			};

		mod.recordFresh(client, iframe, oldWin, 'https://other.test/', wrap);
		assert.equal(mod.frameDestination(client, iframe), 'https://other.test/');
		assert.equal(oldWin.length, 3);
		assert.equal(oldWin.closed, false);
		oldWin.focus();
		oldWin.blur();
		assert.equal(focused, 1);
		assert.equal(blurred, 1);

		assert.deepEqual(mod.frameOfHeld(client, oldWin), {
			element: iframe,
			now: newWin,
		});
		iframe._connected = false;
		assert.deepEqual(mod.frameOfHeld(client, oldWin), {
			element: iframe,
			now: null,
		});
		assert.equal(mod.frameOfHeld(client, null), null);

		mod.forgetDestination(client, iframe);
		assert.equal(mod.frameDestination(client, iframe), 'https://initial.test/');
	});
});

test('freshFrame swaps connected frame, sets route or removes src, and records appliedAttribute', async () => {
	await withFakeDOM(({ mod, FakeDocument, FakeElement, FakeIFrame }) => {
		const doc = new FakeDocument();
		const parent = new FakeElement();
		parent._children = [];
		const sibling = new FakeElement();
		const iframe = new FakeIFrame();
		iframe.nodeName = 'IFRAME';
		iframe._doc = doc;
		iframe._attrs = { src: 'https://old.test/', srcdoc: '<b>hi</b>' };
		parent.appendChild(iframe);
		parent.appendChild(sibling);
		iframe._next = sibling;

		// Detached frame returns false
		const detached = new FakeIFrame();
		assert.equal(mod.freshFrame(detached, 'https://proxy.test/r1'), false);

		// GET swap writes routed src and clears srcdoc
		assert.equal(mod.freshFrame(iframe, 'https://proxy.test/r1'), true);
		assert.equal(iframe.getAttribute('src'), 'https://proxy.test/r1');
		assert.equal(iframe.getAttribute('srcdoc'), null);
		assert.deepEqual(parent._children, [iframe, sibling]);
		assert.equal(mod.appliedCalls[0].name, 'src');
		assert.equal(mod.appliedCalls[0].val, 'https://proxy.test/r1');

		// Null route leaves frame on about:blank and marks swappingFrames
		assert.equal(mod.freshFrame(iframe, null), true);
		assert.equal(iframe.getAttribute('src'), null);
		assert.equal(mod.swappingFrames.has(iframe), true);
	});
});
