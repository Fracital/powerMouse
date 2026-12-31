import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { useNatives } from './src/extensions/runtime/natives.ts';
				export { extensionViews, i18nApi, VIEW_MARK } from './src/extensions/runtime/api.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	return import(url);
}

const mod = await loadBundle();

function setNatives(
	top,
	{ language = 'fr-CA', languages = ['fr-CA', 'en-US'] } = {},
) {
	mod.useNatives({
		global: { top },
		language,
		languages,
		JSON: globalThis.JSON,
		Reflect: globalThis.Reflect,
		Error: globalThis.Error,
		TypeError: globalThis.TypeError,
		Promise: globalThis.Promise,
		defineProperty: Object.defineProperty,
		getOwnPropertyDescriptor: Object.getOwnPropertyDescriptor,
		setPrototypeOf: Object.setPrototypeOf,
		structuredClone: globalThis.structuredClone.bind(globalThis),
		setTimeout: globalThis.setTimeout.bind(globalThis),
		clearTimeout: globalThis.clearTimeout.bind(globalThis),
		randomUUID: () => '00000000-0000-4000-8000-000000000001',
		callback: (fn) => fn,
		console: globalThis.console,
	});
}

function makeWin(mark, children = []) {
	const win = { length: children.length };
	if (mark) win[mod.VIEW_MARK] = mark;
	for (let i = 0; i < children.length; i++) win[i] = children[i];
	return win;
}

function makeCtx(manifestVersion, id = 'ext-a') {
	return {
		ext: {
			id,
			uiLocale: 'fr',
			manifest: { manifest_version: manifestVersion },
			messages: [
				{
					hello: {
						message: 'Bonjour $1 ($2 / $3)',
					},
					greeting: {
						message: 'Salut $WHO$!',
						placeholders: {
							who: { content: '$1' },
						},
					},
				},
				{
					fallback_only: {
						message: 'From default catalog',
					},
				},
			],
		},
		sync: (fn) => fn,
		method:
			(fn) =>
			async (...args) =>
				fn(...args),
	};
}

test('extensionViews filters MV2/MV3 kinds, tabId, windowId, cross-origin throws, and depth limit', () => {
	const popup = makeWin({ id: 'ext-a', kind: 'popup', tabId: -1 });
	const tab1 = makeWin({ id: 'ext-a', kind: 'tab', tabId: 10 });
	const tab2 = makeWin({ id: 'ext-a', kind: 'page', tabId: 20 });
	const bg = makeWin({ id: 'ext-a', kind: 'background', tabId: -1 });
	const offscreen = makeWin({ id: 'ext-a', kind: 'offscreen', tabId: -1 });
	const otherExt = makeWin({ id: 'ext-b', kind: 'popup', tabId: -1 });

	const xoriginMark = { length: 0 };
	Object.defineProperty(xoriginMark, mod.VIEW_MARK, {
		get() {
			throw new Error('cross-origin mark');
		},
	});
	const xoriginLen = {};
	Object.defineProperty(xoriginLen, 'length', {
		get() {
			throw new Error('cross-origin length');
		},
	});
	const xoriginChild = { length: 2, 1: tab2 };
	Object.defineProperty(xoriginChild, 0, {
		get() {
			throw new Error('cross-origin child');
		},
	});

	// Build a chain deeper than 32 levels; depth 33 is skipped, depth 34 unreachable
	let deepLeaf = makeWin({ id: 'ext-a', kind: 'tab', tabId: 99 });
	for (let d = 0; d < 35; d++) {
		deepLeaf = makeWin(null, [deepLeaf]);
	}

	const top = makeWin(null, [
		popup,
		makeWin(null, [tab1, bg, offscreen, otherExt]),
		xoriginMark,
		xoriginLen,
		xoriginChild,
		deepLeaf,
	]);
	setNatives(top);

	const mv3 = makeCtx(3);
	assert.deepEqual(mod.extensionViews(mv3), [popup, tab1, tab2]);
	assert.deepEqual(mod.extensionViews(mv3, { type: 'popup' }), [popup]);
	assert.deepEqual(mod.extensionViews(mv3, { type: 'tab' }), [tab1, tab2]);
	assert.deepEqual(mod.extensionViews(mv3, { tabId: 10 }), [tab1]);
	assert.deepEqual(mod.extensionViews(mv3, { windowId: -2 }), [
		popup,
		tab1,
		tab2,
	]);
	assert.deepEqual(mod.extensionViews(mv3, { windowId: 1 }), [
		popup,
		tab1,
		tab2,
	]);
	assert.deepEqual(mod.extensionViews(mv3, { windowId: 999 }), []);

	const mv2 = makeCtx(2);
	assert.deepEqual(mod.extensionViews(mv2), [popup, tab1, bg, tab2]);
	assert.deepEqual(mod.extensionViews(mv2, { type: 'tab' }), [tab1, tab2]);
	assert.deepEqual(mod.extensionViews(mv2, { windowId: 999 }), [bg]);
});

test('i18nApi resolves messages with special placeholders, language fallback, accept languages, and detectLanguage', async () => {
	setNatives(makeWin(null), {
		language: 'fr-CA',
		languages: ['fr-CA', 'en-US'],
	});
	const ctx = makeCtx(3, 'my-ext-id');
	const i18n = mod.i18nApi(ctx);

	assert.equal(i18n.getUILanguage(), 'fr-CA');
	assert.equal(i18n.getMessage('@@extension_id'), 'my-ext-id');
	assert.equal(i18n.getMessage('@@ui_locale'), 'fr');
	assert.equal(i18n.getMessage('@@bidi_dir'), 'ltr');
	assert.equal(i18n.getMessage('@@bidi_reversed_dir'), 'rtl');
	assert.equal(i18n.getMessage('@@bidi_start_edge'), 'left');
	assert.equal(i18n.getMessage('@@bidi_end_edge'), 'right');
	assert.equal(
		i18n.getMessage('hello', ['monde', 'a', 'b']),
		'Bonjour monde (a / b)',
	);
	assert.equal(i18n.getMessage('greeting', ['master']), 'Salut master!');
	assert.equal(i18n.getMessage('fallback_only'), 'From default catalog');
	assert.equal(i18n.getMessage('missing_key'), '');
	const langs = await i18n.getAcceptLanguages();
	assert.deepEqual(langs, ['fr-CA', 'en-US']);
	langs.push('de');
	assert.deepEqual(await i18n.getAcceptLanguages(), ['fr-CA', 'en-US']);
	assert.deepEqual(await i18n.detectLanguage('bonjour'), {
		isReliable: false,
		languages: [],
	});

	setNatives(makeWin(null), { language: '', languages: [] });
	assert.equal(mod.i18nApi(ctx).getUILanguage(), 'en-US');
});
