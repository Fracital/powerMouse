import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import esbuild from 'esbuild';

const root = process.cwd();

async function load(entry) {
	const out = await esbuild.build({
		entryPoints: [path.join(root, entry)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = out.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('activation tracks own vs foreign transient/sticky bits and consumes popups', async () => {
	const {
		LIFESPAN,
		activationState,
		mayOpenPopup,
		popupOpened,
		markActivation,
	} = await load('src/inject/dom/activation.ts');
	assert.equal(LIFESPAN, 5000);

	const globalObj = {
		navigator: { userActivation: { isActive: true, hasBeenActive: true } },
	};
	const client = {
		global: globalObj,
		proxiedTop: globalObj,
		names: { client: '$P$s' },
		getModule: () => null,
		activationGatesPart: () => {
			throw new Error('none');
		},
	};
	globalObj.$P$s = client;

	assert.equal(activationState(client), 1 | 2 | 4 | 8);
	assert.equal(mayOpenPopup(client), true);

	// Foreign activation suppresses transient and sticky bits
	const now = Date.now();
	markActivation(client, true, now);
	assert.equal(activationState(client), 4 | 8);
	assert.equal(mayOpenPopup(client), false);

	// Own activation restores both transient and sticky
	markActivation(client, false, now);
	assert.equal(activationState(client), 1 | 2 | 4 | 8);
	assert.equal(mayOpenPopup(client), true);

	// Opening a popup consumes transient activation on the tab top
	popupOpened(client);
	assert.equal(mayOpenPopup(client), false);
});

test('matchIabSlot maps desktop and mobile dimensions to standard IAB slots', async () => {
	const { matchIabSlot } = await load('src/inject/dom/adReplace.ts');

	assert.equal(matchIabSlot(100, 100, 1280), null);
	assert.equal(matchIabSlot(Number.NaN, 250, 1280), null);
	assert.deepEqual(matchIabSlot(320, 50, 390), {
		kind: 'mobile-banner',
		width: 320,
		height: 50,
	});
	assert.deepEqual(matchIabSlot(300, 250, 390), {
		kind: 'medium-rect',
		width: 300,
		height: 250,
	});
	assert.equal(matchIabSlot(200, 200, 390), null);

	assert.deepEqual(matchIabSlot(970, 250, 1280), {
		kind: 'billboard',
		width: 970,
		height: 250,
	});
	assert.deepEqual(matchIabSlot(728, 90, 1280), {
		kind: 'leaderboard',
		width: 728,
		height: 90,
	});
	assert.deepEqual(matchIabSlot(300, 600, 1280), {
		kind: 'half-page',
		width: 300,
		height: 600,
	});
	assert.deepEqual(matchIabSlot(336, 280, 1280), {
		kind: 'large-rect',
		width: 336,
		height: 280,
	});
	assert.deepEqual(matchIabSlot(300, 250, 1280), {
		kind: 'medium-rect',
		width: 300,
		height: 250,
	});
	assert.deepEqual(matchIabSlot(160, 600, 1280), {
		kind: 'skyscraper',
		width: 160,
		height: 600,
	});
});

test('autofocusFlush returns null in real top and focuses first candidate once stylesheets load', async () => {
	const { autofocusFlush } = await load('src/inject/dom/autofocus.ts');

	const realTop = { global: {}, parent: null, proxiedTop: null };
	realTop.parent = realTop.global;
	realTop.proxiedTop = realTop.global;
	assert.equal(autofocusFlush(realTop), null);

	let activeEl = null;
	const bodyEl = { tag: 'BODY' };
	let readyState = 'loading';
	let sheetLoaded = false;
	const rafs = [];
	const input = {
		focused: false,
	};
	function HTMLElement() {}
	HTMLElement.prototype.focus = function () {
		this.focused = true;
		if (this === input) activeEl = input;
	};
	Object.setPrototypeOf(input, HTMLElement.prototype);

	function Document() {}
	Object.defineProperties(Document.prototype, {
		activeElement: { get: () => activeEl },
		body: { get: () => bodyEl },
		readyState: { get: () => readyState },
	});
	Document.prototype.querySelectorAll = function (sel) {
		if (sel === '[autofocus]') return [input];
		if (sel === 'link[rel~=stylesheet i]') return [{ tag: 'LINK' }];
		return [];
	};
	Document.prototype.querySelector = () => null;

	function HTMLLinkElement() {}
	Object.defineProperties(HTMLLinkElement.prototype, {
		sheet: { get: () => (sheetLoaded ? {} : null) },
		disabled: { get: () => false },
	});

	const globalObj = {
		document: Object.create(Document.prototype),
		Document,
		HTMLLinkElement,
		HTMLElement,
		requestAnimationFrame: (cb) => {
			rafs.push(cb);
			return rafs.length;
		},
	};
	const schedule = autofocusFlush({
		global: globalObj,
		proxiedTop: globalObj,
		parent: {},
	});
	assert.equal(typeof schedule, 'function');

	// First flush waits because stylesheet is still loading
	schedule();
	rafs.shift()();
	assert.equal(input.focused, false);

	// Once stylesheet loads, flush focuses candidate
	sheetLoaded = true;
	readyState = 'complete';
	rafs.shift()();
	assert.equal(input.focused, true);
});
