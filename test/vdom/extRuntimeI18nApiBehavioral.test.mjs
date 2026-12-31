import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { i18nApi } from './src/extensions/runtime/api.ts';
				export { useNatives } from './src/extensions/runtime/natives.ts';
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
mod.useNatives({
	language: 'fr-FR',
	languages: ['fr-FR', 'en-US'],
	Promise,
	Error,
	TypeError,
	JSON,
	setTimeout,
	Reflect,
});

test('i18nApi exposes special messages, localized lookup, language copy, and detectLanguage stub', async () => {
	const extId = 'a'.repeat(32);
	const ctx = {
		ext: {
			id: extId,
			uiLocale: 'fr_FR',
			messages: [{ welcome: { message: 'Bonjour $1' } }],
		},
		sync: (run) => run,
		method:
			(run) =>
			(...args) =>
				Promise.resolve().then(() => run(...args)),
	};

	const i18n = mod.i18nApi(ctx);
	assert.equal(i18n.getMessage('@@extension_id'), extId);
	assert.equal(i18n.getMessage('@@ui_locale'), 'fr_FR');
	assert.equal(i18n.getMessage('@@bidi_dir'), 'ltr');
	assert.equal(i18n.getMessage('@@bidi_reversed_dir'), 'rtl');
	assert.equal(i18n.getMessage('@@bidi_start_edge'), 'left');
	assert.equal(i18n.getMessage('@@bidi_end_edge'), 'right');
	assert.equal(i18n.getMessage('WELCOME', ['Ada']), 'Bonjour Ada');
	assert.equal(i18n.getUILanguage(), 'fr-FR');

	const langs = await i18n.getAcceptLanguages();
	assert.deepEqual(langs, ['fr-FR', 'en-US']);
	langs.push('de');
	assert.deepEqual(await i18n.getAcceptLanguages(), ['fr-FR', 'en-US']);

	assert.deepEqual(await i18n.detectLanguage('hello'), {
		isReliable: false,
		languages: [],
	});
});
