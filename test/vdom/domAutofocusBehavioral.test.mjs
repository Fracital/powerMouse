import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleAndImport(relEntry) {
	const result = await esbuild.build({
		entryPoints: [repoRoot + '/' + relEntry],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`
	);
}

function makeFakeEnv({
	readyState = 'complete',
	hasTarget = false,
	links = [],
	candidates = [],
	isRealTop = false,
	notProxiedTop = false,
} = {}) {
	class FakeHTMLElement {
		constructor(id, takesFocus = true) {
			this.id = id;
			this._takesFocus = takesFocus;
			this.focusCalls = 0;
		}
		focus() {
			this.focusCalls += 1;
			if (this._takesFocus) doc._activeElement = this;
		}
	}
	class FakeSVGElement {}
	class FakeMathMLElement {}
	class FakeHTMLLinkElement {
		constructor({ sheet = null, disabled = false } = {}) {
			this._sheet = sheet;
			this._disabled = disabled;
		}
		get sheet() {
			return this._sheet;
		}
		get disabled() {
			return this._disabled;
		}
	}

	const body = new FakeHTMLElement('body');
	const doc = {
		_activeElement: body,
		_body: body,
		_readyState: readyState,
	};
	let currentLinks = links;
	let currentCandidates = candidates;
	class FakeDocument {
		get activeElement() {
			return this._activeElement;
		}
		get body() {
			return this._body;
		}
		get readyState() {
			return this._readyState;
		}
		querySelector(sel) {
			if (sel === ':target') return hasTarget ? {} : null;
			return null;
		}
		querySelectorAll(sel) {
			if (sel === '[autofocus]') return currentCandidates;
			if (sel === 'link[rel~=stylesheet i]') return currentLinks;
			return [];
		}
	}
	Object.setPrototypeOf(doc, FakeDocument.prototype);

	const rafQueue = [];
	const globalObj = {
		document: doc,
		Document: FakeDocument,
		HTMLElement: FakeHTMLElement,
		SVGElement: FakeSVGElement,
		MathMLElement: FakeMathMLElement,
		HTMLLinkElement: FakeHTMLLinkElement,
		requestAnimationFrame(cb) {
			rafQueue.push(cb);
			return rafQueue.length;
		},
	};
	const client = {
		global: globalObj,
		proxiedTop: notProxiedTop ? {} : globalObj,
		parent: isRealTop ? globalObj : {},
	};

	return {
		client,
		doc,
		body,
		rafQueue,
		FakeHTMLElement,
		FakeHTMLLinkElement,
		flushRaf: () => {
			if (rafQueue.length) rafQueue.shift()();
		},
		setLists: ({ links: l, candidates: c }) => {
			currentLinks = l;
			currentCandidates = c;
		},
	};
}

test('autofocusFlush returns null outside proxied top and focuses first focusable candidate', async () => {
	const { autofocusFlush } = await bundleAndImport(
		'src/inject/dom/autofocus.ts',
	);

	// Real top and non-proxied-top return null.
	assert.equal(autofocusFlush(makeFakeEnv({ isRealTop: true }).client), null);
	assert.equal(
		autofocusFlush(makeFakeEnv({ notProxiedTop: true }).client),
		null,
	);

	// Waits for pending stylesheet before focusing.
	const env2 = makeFakeEnv({
		readyState: 'interactive',
		links: [],
		candidates: [],
	});
	const pendingLink = new env2.FakeHTMLLinkElement({
		sheet: null,
		disabled: false,
	});
	const skipEl = new env2.FakeHTMLElement('skip', false);
	const inputEl = new env2.FakeHTMLElement('input', true);
	env2.setLists({ links: [pendingLink], candidates: [skipEl, inputEl] });
	const schedule = autofocusFlush(env2.client);
	assert.equal(typeof schedule, 'function');
	schedule();
	schedule();
	assert.equal(env2.rafQueue.length, 1);

	env2.flushRaf();
	assert.equal(skipEl.focusCalls, 0);
	assert.equal(inputEl.focusCalls, 0);
	assert.equal(env2.rafQueue.length, 1);

	// Once stylesheet finishes loading, tries skipEl (fails) then focuses inputEl and stops.
	pendingLink._sheet = {};
	env2.flushRaf();
	assert.equal(skipEl.focusCalls, 1);
	assert.equal(inputEl.focusCalls, 1);
	assert.equal(env2.doc._activeElement, inputEl);

	// Further schedule() calls are no-ops after processed=true.
	schedule();
	assert.equal(env2.rafQueue.length, 0);
});

test('autofocusFlush skips autofocus when :target exists or document is already focused', async () => {
	const { autofocusFlush } = await bundleAndImport(
		'src/inject/dom/autofocus.ts',
	);

	// :target present aborts autofocus.
	const e1 = makeFakeEnv();
	const cand1 = new e1.FakeHTMLElement('c1', true);
	const targetEnv = makeFakeEnv({ hasTarget: true, candidates: [cand1] });
	const sched1 = autofocusFlush(targetEnv.client);
	sched1();
	targetEnv.flushRaf();
	assert.equal(cand1.focusCalls, 0);

	// Already-focused non-body activeElement aborts autofocus.
	const e2 = makeFakeEnv();
	const cand2 = new e2.FakeHTMLElement('c2', true);
	const other = new e2.FakeHTMLElement('other', true);
	const focusedEnv = makeFakeEnv({ candidates: [cand2] });
	focusedEnv.doc._activeElement = other;
	const sched2 = autofocusFlush(focusedEnv.client);
	sched2();
	focusedEnv.flushRaf();
	assert.equal(cand2.focusCalls, 0);
});
