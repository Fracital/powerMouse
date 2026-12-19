import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const mainJsPath = path.resolve(
	import.meta.dirname,
	'../../demo/public/pm/main.js',
);
const source = fs.readFileSync(mainJsPath, 'utf8');

function makeClassList(initial = []) {
	const set = new Set(initial);
	return {
		add: (...names) => {
			for (const n of names) set.add(n);
		},
		remove: (...names) => {
			for (const n of names) set.delete(n);
		},
		contains: (name) => set.has(name),
		toggle: (name, force) => {
			if (force === undefined) {
				if (set.has(name)) {
					set.delete(name);
					return false;
				}
				set.add(name);
				return true;
			}
			if (force) set.add(name);
			else set.delete(name);
			return Boolean(force);
		},
		values: () => [...set],
	};
}

function extractPopstateHandler() {
	const match = source.match(
		/addEventListener\('popstate',\s*\(\)\s*=>\s*\{[\s\S]*?\n\}\);/,
	);
	assert.ok(match, 'expected popstate listener in demo/public/pm/main.js');
	return match[0];
}

function extractRestoreTabsFunction() {
	const match = source.match(
		/function restoreTabs\(token,\s*record\)\s*\{[\s\S]*?\n\}/,
	);
	assert.ok(match, 'expected restoreTabs function in demo/public/pm/main.js');
	return match[0];
}

function extractPageshowHandler() {
	const match = source.match(
		/window\.addEventListener\('pageshow',\s*\(ev\)\s*=>\s*\{[\s\S]*?\n\}\);/,
	);
	assert.ok(match, 'expected pageshow listener in demo/public/pm/main.js');
	return match[0];
}

test('popstate calls showBrowser() even when stepping to the already-active tab after showLanding()', async () => {
	const popstateSrc = extractPopstateHandler();
	const calls = {
		activateTab: 0,
		showBrowser: 0,
		showLanding: 0,
		writeAddress: 0,
		syncToolbar: 0,
		go: [],
	};
	const browser = { classList: makeClassList(['hidden']) };
	const tab = {
		sid: 7,
		url: 'https://example.com/',
		pending: Promise.resolve(),
		frame: {
			called: null,
			go: async (url) => {
				calls.go.push(url);
				return true;
			},
		},
	};
	let listener = null;
	const factory = new Function(
		'ctx',
		`
		const {
			addEventListener,
			addressToken,
			session,
			location,
			browser,
			tabs,
			showLanding,
			showBrowser,
			activateTab,
			writeAddress,
			syncToolbar,
		} = ctx;
		let activeTab = ctx.activeTab;
		let stepping = '';
		${popstateSrc}
		return { getStepping: () => stepping };
		`,
	);
	const handle = factory({
		addEventListener: (type, fn) => {
			if (type === 'popstate') listener = fn;
		},
		addressToken: () => '101',
		session: {
			tokens: { 101: { tab: 7, entry: 1, url: 'https://example.com/' } },
		},
		location: { hash: '' },
		browser,
		tabs: [tab],
		activeTab: tab,
		showLanding: () => {
			calls.showLanding++;
		},
		showBrowser: () => {
			calls.showBrowser++;
			browser.classList.remove('hidden');
		},
		activateTab: () => {
			calls.activateTab++;
		},
		writeAddress: () => {
			calls.writeAddress++;
		},
		syncToolbar: () => {
			calls.syncToolbar++;
		},
	});

	assert.ok(listener);
	listener();
	assert.equal(calls.activateTab, 0);
	assert.equal(calls.showBrowser, 1);
	assert.equal(browser.classList.contains('hidden'), false);
	assert.equal(calls.go.length, 0);
	assert.equal(calls.writeAddress, 1);
	assert.equal(handle.getStepping(), '');
});

test('popstate navigates tab.frame in Shadow/Worker mode when record.url differs from tab.url', async () => {
	const popstateSrc = extractPopstateHandler();
	const calls = {
		showBrowser: 0,
		syncToolbar: 0,
		writeAddress: 0,
		go: [],
	};
	const browser = { classList: makeClassList() };
	const tab = {
		sid: 9,
		url: 'https://old.example/',
		pending: Promise.resolve(),
		frame: {
			called: null,
			go: async (url) => {
				calls.go.push(url);
				return true;
			},
		},
	};
	let listener = null;
	const factory = new Function(
		'ctx',
		`
		const {
			addEventListener,
			addressToken,
			session,
			location,
			browser,
			tabs,
			showLanding,
			showBrowser,
			activateTab,
			writeAddress,
			syncToolbar,
		} = ctx;
		let activeTab = ctx.activeTab;
		let stepping = '';
		${popstateSrc}
		return { getStepping: () => stepping };
		`,
	);
	const handle = factory({
		addEventListener: (type, fn) => {
			if (type === 'popstate') listener = fn;
		},
		addressToken: () => '202',
		session: {
			tokens: {
				202: { tab: 9, entry: 2, url: 'https://new.example/page' },
			},
		},
		location: { hash: '' },
		browser,
		tabs: [tab],
		activeTab: tab,
		showLanding: () => {},
		showBrowser: () => {
			calls.showBrowser++;
		},
		activateTab: () => {},
		writeAddress: () => {
			calls.writeAddress++;
		},
		syncToolbar: () => {
			calls.syncToolbar++;
		},
	});

	listener();
	await tab.pending;
	await Promise.resolve();
	assert.equal(calls.showBrowser, 1);
	assert.equal(tab.url, 'https://new.example/page');
	assert.deepEqual(calls.go, ['https://new.example/page']);
	assert.equal(calls.writeAddress, 0);
	assert.equal(calls.syncToolbar, 1);
	assert.equal(handle.getStepping(), '');
});

test('restoreTabs falls back to kept tab url when record.url is empty', () => {
	const restoreSrc = extractRestoreTabsFunction();
	const calls = {
		activateTab: [],
		navigate: [],
		showLanding: 0,
	};
	const tabs = [];
	const factory = new Function(
		'ctx',
		`
		const {
			session,
			tabs,
			isShadowEngine,
			JUST_CALL,
			createTab,
			activateTab,
			navigate,
			showLanding,
			writeAddress,
			controller,
		} = ctx;
		let stepping = '';
		${restoreSrc}
		return { restoreTabs };
		`,
	);
	const { restoreTabs } = factory({
		session: {
			tabs: [{ id: 1, url: 'https://kept.example/home' }],
			tokens: { 303: { tab: 1, url: '' } },
		},
		tabs,
		isShadowEngine: () => true,
		JUST_CALL: false,
		createTab: (id) => {
			const t = {
				id,
				url: '',
				calling: null,
				frame: { go: async () => true, called: null },
			};
			tabs.push(t);
			return t;
		},
		activateTab: (t) => calls.activateTab.push(t),
		navigate: (u) => calls.navigate.push(u),
		showLanding: () => {
			calls.showLanding++;
		},
		writeAddress: () => {},
		controller: null,
	});

	restoreTabs('303', { tab: 1, url: '' });
	assert.equal(calls.showLanding, 0);
	assert.equal(calls.activateTab.length, 1);
	assert.deepEqual(calls.navigate, ['https://kept.example/home']);
});

test('restoreTabs calls showLanding() when targetUrl is empty and no called entries exist', () => {
	const restoreSrc = extractRestoreTabsFunction();
	const calls = {
		activateTab: [],
		navigate: [],
		showLanding: 0,
	};
	const tabs = [];
	const factory = new Function(
		'ctx',
		`
		const {
			session,
			tabs,
			isShadowEngine,
			JUST_CALL,
			createTab,
			activateTab,
			navigate,
			showLanding,
			writeAddress,
			controller,
		} = ctx;
		let stepping = '';
		${restoreSrc}
		return { restoreTabs };
		`,
	);
	const { restoreTabs } = factory({
		session: {
			tabs: [{ id: 1, url: '' }],
			tokens: { 404: { tab: 1, url: '' } },
		},
		tabs,
		isShadowEngine: () => false,
		JUST_CALL: true,
		createTab: (id) => {
			const t = {
				id,
				url: '',
				calling: null,
				frame: { go: async () => true, called: null },
			};
			tabs.push(t);
			return t;
		},
		activateTab: (t) => calls.activateTab.push(t),
		navigate: (u) => calls.navigate.push(u),
		showLanding: () => {
			calls.showLanding++;
		},
		writeAddress: () => {},
		controller: null,
	});

	restoreTabs('404', { tab: 1, url: '' });
	assert.equal(calls.showLanding, 1);
	assert.equal(calls.activateTab.length, 0);
	assert.equal(calls.navigate.length, 0);
});

function createPageshowHarness({
	docClasses = [],
	browserHidden = false,
	landingHidden = true,
	activeTab = null,
	bootSettled = true,
	pressedEarly = false,
} = {}) {
	const pageshowSrc = extractPageshowHandler();
	const docClassList = makeClassList(docClasses);
	const browser = { classList: makeClassList(browserHidden ? ['hidden'] : []) };
	const landing = { classList: makeClassList(landingHidden ? ['hidden'] : []) };
	const calls = {
		showBrowser: 0,
		showLanding: 0,
		navigate: [],
	};
	let listener = null;
	const factory = new Function(
		'ctx',
		`
		const {
			window,
			clearStuckBootClasses,
			browser,
			landing,
			activeTab,
			bootSettled,
			pressedEarly,
			showBrowser,
			showLanding,
			navigate,
		} = ctx;
		${pageshowSrc}
		`,
	);
	factory({
		window: {
			addEventListener: (type, fn) => {
				if (type === 'pageshow') listener = fn;
			},
		},
		clearStuckBootClasses: () => docClassList.remove('opening', 'restoring'),
		browser,
		landing,
		activeTab,
		bootSettled,
		pressedEarly,
		showBrowser: () => {
			calls.showBrowser++;
			browser.classList.remove('hidden');
			landing.classList.add('hidden');
		},
		showLanding: () => {
			calls.showLanding++;
			landing.classList.remove('hidden');
			browser.classList.add('hidden');
		},
		navigate: (url) => {
			calls.navigate.push(url);
		},
	});
	return { listener, docClassList, browser, landing, calls };
}

test('pageshow clears stuck opening/restoring classes and restores view on persisted bfcache when both views hidden', () => {
	const hWithUrl = createPageshowHarness({
		docClasses: ['opening', 'restoring'],
		browserHidden: true,
		landingHidden: true,
		activeTab: { url: 'https://example.com/' },
	});
	hWithUrl.listener({ persisted: true });
	assert.equal(hWithUrl.docClassList.contains('opening'), false);
	assert.equal(hWithUrl.docClassList.contains('restoring'), false);
	assert.equal(hWithUrl.calls.showBrowser, 1);
	assert.equal(hWithUrl.calls.showLanding, 0);

	const hWithoutUrl = createPageshowHarness({
		docClasses: ['restoring'],
		browserHidden: true,
		landingHidden: true,
		activeTab: null,
	});
	hWithoutUrl.listener({ persisted: true });
	assert.equal(hWithoutUrl.docClassList.contains('restoring'), false);
	assert.equal(hWithoutUrl.calls.showLanding, 1);
	assert.equal(hWithoutUrl.calls.showBrowser, 0);
});

test('pageshow re-navigates blank shadow or about:blank iframe, or notifies resize when alive', () => {
	let resized = 0;
	const hDeadShadow = createPageshowHarness({
		browserHidden: false,
		landingHidden: true,
		activeTab: {
			url: 'https://shadow.example/',
			shadow: {
				url: 'about:blank',
				disposed: false,
				notifyViewportResize: () => {
					resized++;
				},
			},
			element: { isConnected: true, childNodes: [{}] },
		},
	});
	hDeadShadow.listener({ persisted: true });
	assert.deepEqual(hDeadShadow.calls.navigate, ['https://shadow.example/']);
	assert.equal(resized, 0);

	const hLiveShadow = createPageshowHarness({
		browserHidden: false,
		landingHidden: true,
		activeTab: {
			url: 'https://shadow.example/',
			shadow: {
				url: 'https://shadow.example/',
				disposed: false,
				notifyViewportResize: () => {
					resized++;
				},
			},
			element: {
				isConnected: true,
				childNodes: [],
				shadowRoot: { childNodes: [{}] },
			},
		},
	});
	hLiveShadow.listener({ persisted: true });
	assert.deepEqual(hLiveShadow.calls.navigate, []);
	assert.equal(resized, 1);

	const hBlankIframe = createPageshowHarness({
		browserHidden: false,
		landingHidden: true,
		activeTab: {
			url: 'https://iframe.example/',
			element: {
				tagName: 'IFRAME',
				getAttribute: () => 'about:blank',
				contentWindow: { location: { href: 'about:blank' } },
			},
		},
	});
	hBlankIframe.listener({ persisted: true });
	assert.deepEqual(hBlankIframe.calls.navigate, ['https://iframe.example/']);
});

test('pageshow does not kick browser back to landing during initial non-persisted boot', () => {
	const h = createPageshowHarness({
		docClasses: ['restoring'],
		browserHidden: false,
		landingHidden: true,
		activeTab: null,
		bootSettled: false,
	});
	h.listener({ persisted: false });
	assert.equal(h.docClassList.contains('restoring'), false);
	assert.equal(h.calls.showLanding, 0);
});

test('boot sequence clears opening/restoring in finally, catch, and stall timer', () => {
	assert.match(
		source,
		/const clearStuckBootClasses = \(\) => \{\s*document\.documentElement\.classList\.remove\('opening', 'restoring'\);\s*\};/,
	);
	assert.match(
		source,
		/const bootStallTimer = setTimeout\(clearStuckBootClasses,\s*15000\);/,
	);
	assert.match(
		source,
		/finally\s*\{\s*bootSettled = true;\s*clearTimeout\(bootStallTimer\);\s*clearStuckBootClasses\(\);\s*\}/,
	);
});
