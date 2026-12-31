import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleAdReplace() {
	const result = await esbuild.build({
		entryPoints: [path.join(repoRoot, 'src/inject/dom/adReplace.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

test('matchIabSlot maps mobile and desktop dimensions to standard IAB slots', async () => {
	const { matchIabSlot } = await bundleAdReplace();

	assert.equal(matchIabSlot(NaN, 250, 1280), null);
	assert.equal(matchIabSlot(100, 100, 1280), null);

	// Mobile viewport (< 500)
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
	assert.equal(matchIabSlot(250, 250, 390), null);

	// Desktop viewport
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
	assert.deepEqual(matchIabSlot(728, 220, 1280), {
		kind: 'billboard',
		width: 970,
		height: 250,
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
	assert.equal(matchIabSlot(200, 100, 1280), null);
});

test('createAdReplace prioritizes shim slots, filters junk, handles bad selectors, and tears down cleanly', async () => {
	const { createAdReplace } = await bundleAdReplace();

	const body = { _tag: 'BODY', _parent: null, _connected: true, _attrs: {} };
	const makeEl = (tag, attrs = {}, text = '', parent = body) => ({
		_tag: tag,
		_attrs: attrs,
		_text: text,
		_parent: parent,
		_connected: true,
		_style: {},
		_rect: { width: 0, height: 0 },
	});

	const shimEl = makeEl('DIV', {
		'data-stomp-ad-slot': '1',
		'data-stomp-ad-size': '300x250',
	});
	const modalJunk = makeEl('DIV', {
		class: 'cookie-modal',
		'data-stomp-ad-size': '300x250',
	});
	const validCosmetic = makeEl('DIV', {
		class: 'banner-slot',
		'data-stomp-ad-size': '728x90',
	});
	const longText = makeEl(
		'DIV',
		{ class: 'content-box', 'data-stomp-ad-size': '300x250' },
		'a'.repeat(220),
	);

	const timers = [];
	const natives = {
		getAttribute(name) {
			return this._attrs[name] ?? null;
		},
		tagName() {
			return this._tag;
		},
		parentElement() {
			return this._parent;
		},
		isConnected() {
			return this._connected;
		},
		contains(other) {
			return this === other;
		},
		elementQueryOne() {
			return null;
		},
		textContent() {
			return this._text;
		},
		styleOf(el) {
			return el._style;
		},
		getPropertyValue(prop) {
			return this._style[prop] ?? '';
		},
		setProperty(prop, val) {
			this._style[prop] = val;
		},
		getBoundingClientRect() {
			return this._rect;
		},
		getComputedStyle() {
			return { _style: {} };
		},
		remove() {
			this._connected = false;
		},
		setTimeout(fn) {
			timers.push(fn);
			return timers.length;
		},
		clearTimeout() {},
		addEventListener() {},
	};

	const events = [];
	const queryAll = (_doc, sel) => {
		if (sel.includes(':bad')) throw new SyntaxError('invalid selector');
		if (sel === '[data-stomp-ad-slot]') return [shimEl];
		if (sel.includes('.cookie-modal')) return [modalJunk];
		if (sel.includes('.content-box')) return [longText];
		if (sel.includes('.banner-slot')) return [validCosmetic];
		return [];
	};

	const ctrl = createAdReplace(
		natives,
		{ innerWidth: 1280, innerHeight: 800 },
		{ hidden: false, readyState: 'complete' },
		2,
		['.cookie-modal', '.content-box', ':bad', '.banner-slot'],
		queryAll,
		undefined,
		(fn) => fn,
		(msg) => events.push(msg),
	);

	ctrl.scan();
	assert.equal(timers.length, 1);
	timers.shift()();

	assert.equal(events.length, 2);
	assert.deepEqual(events[0], {
		type: 'slot',
		slotId: 'stomp-slot-1',
		kind: 'medium-rect',
		width: 300,
		height: 250,
		source: 'shim',
	});
	assert.deepEqual(events[1], {
		type: 'slot',
		slotId: 'stomp-slot-2',
		kind: 'leaderboard',
		width: 728,
		height: 90,
		source: 'cosmetic',
	});

	// destroy prevents further scans
	ctrl.destroy();
	ctrl.scan();
	assert.equal(timers.length, 0);
});
