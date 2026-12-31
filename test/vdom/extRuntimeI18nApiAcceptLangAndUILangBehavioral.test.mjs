import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadApi() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { i18nApi, extensionViews, VIEW_MARK } from './src/extensions/runtime/api.ts';
				export { useNatives } from './src/extensions/runtime/natives.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const dataUrl = `data:text/javascript;base64,${Buffer.from(
		result.outputFiles[0].text,
	).toString('base64')}`;
	return import(dataUrl);
}

test('i18nApi resolves special bidi/locale tokens and copies languages; extensionViews filters frame tree safely', async () => {
	const { i18nApi, extensionViews, VIEW_MARK, useNatives } = await loadApi();
	const extId = 'a'.repeat(32);

	const popupWin = {
		length: 0,
		[VIEW_MARK]: { id: extId, kind: 'popup', tabId: 5 },
	};
	const tabWin = {
		length: 0,
		[VIEW_MARK]: { id: extId, kind: 'tab', tabId: 7 },
	};
	const offscreenWin = {
		length: 0,
		[VIEW_MARK]: { id: extId, kind: 'offscreen', tabId: -1 },
	};
	const bgWin = {
		length: 0,
		[VIEW_MARK]: { id: extId, kind: 'background', tabId: -1 },
	};
	const crossOrigin = {
		get [VIEW_MARK]() {
			throw new Error('cross-origin');
		},
		get length() {
			throw new Error('cross-origin');
		},
	};
	const topWin = {
		length: 5,
		0: popupWin,
		1: tabWin,
		2: offscreenWin,
		3: bgWin,
		4: crossOrigin,
	};
	topWin.top = topWin;

	useNatives({
		global: topWin,
		Promise,
		JSON,
		Error,
		Reflect,
		language: '',
		languages: ['en-US', 'ja'],
	});

	const ctx = {
		ext: {
			id: extId,
			uiLocale: 'en_US',
			manifest: { manifest_version: 2 },
			messages: [{ greeting: { message: 'hello' } }],
		},
		sync: (fn) => fn,
		method:
			(run) =>
			(...args) =>
				Promise.resolve().then(() => run(...args)),
	};

	const i18n = i18nApi(ctx);
	assert.equal(i18n.getMessage('@@extension_id'), extId);
	assert.equal(i18n.getMessage('@@ui_locale'), 'en_US');
	assert.equal(i18n.getMessage('@@bidi_dir'), 'ltr');
	assert.equal(i18n.getMessage('@@bidi_reversed_dir'), 'rtl');
	assert.equal(i18n.getMessage('@@bidi_start_edge'), 'left');
	assert.equal(i18n.getMessage('@@bidi_end_edge'), 'right');
	assert.equal(i18n.getMessage('greeting'), 'hello');
	assert.equal(i18n.getUILanguage(), 'en-US');

	const langs = await i18n.getAcceptLanguages();
	langs.push('de');
	assert.deepEqual(await i18n.getAcceptLanguages(), ['en-US', 'ja']);
	assert.deepEqual(await i18n.detectLanguage('hi'), {
		isReliable: false,
		languages: [],
	});

	// MV2 sees popup, tab, and background (never offscreen).
	assert.deepEqual(extensionViews(ctx), [popupWin, tabWin, bgWin]);
	assert.deepEqual(extensionViews(ctx, { type: 'popup' }), [popupWin]);
	assert.deepEqual(extensionViews(ctx, { tabId: 7 }), [tabWin]);

	// MV3 hides background views.
	ctx.ext.manifest.manifest_version = 3;
	assert.deepEqual(extensionViews(ctx), [popupWin, tabWin]);
});
