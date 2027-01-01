import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../..');

function loadTs(relPath) {
	const result = esbuild.buildSync({
		entryPoints: [path.join(root, relPath)],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
	});
	const mod = { exports: {} };
	new Function('require', 'module', 'exports', result.outputFiles[0].text)(
		require,
		mod,
		mod.exports,
	);
	return mod.exports;
}

test('legacyEncoding handles legacyQuery, formEncoding, and legacyFormQuery', () => {
	const { formEncoding, legacyFormQuery, legacyQuery } = loadTs(
		'src/inject/dom/legacyEncoding.ts',
	);

	const sjis = {
		encoding: 'Shift_JIS',
		encode: (text, hasFrag) =>
			`${text.replace('あ', '%82%A0')}${hasFrag ? ':f' : ''}`,
	};
	const iso2022 = {
		encoding: 'ISO-2022-JP',
		encode: (text) => text.replace('\u001b', '%26%2327%3B'),
	};

	assert.equal(legacyQuery('https://a.test/p?q=ascii#あ', sjis), null);
	assert.equal(legacyQuery('https://a.test/p#?q=あ', sjis), null);
	assert.equal(
		legacyQuery('https://a.test/p?q=あ#end', sjis),
		'https://a.test/p?q=%82%A0:f#end',
	);
	assert.equal(
		legacyQuery('https://a.test/p?q=\u001b', iso2022),
		'https://a.test/p?q=%26%2327%3B',
	);

	assert.equal(formEncoding(null, null), 'utf-8');
	assert.equal(formEncoding('utf-8', sjis), 'utf-8');
	assert.equal(formEncoding('bogus, Shift_JIS', sjis), 'document');
	assert.equal(formEncoding('iso-8859-1', sjis), 'other');
	assert.equal(formEncoding('invalid-label', sjis), 'document');

	assert.equal(
		legacyFormQuery(
			[
				['k', 'a b'],
				['q', 'あ#%'],
			],
			sjis,
		),
		'k=a+b&q=%82%A0%23%25%3Af',
	);
});

test('focusAllow resolves sandbox, directives, origins, and unrecognized tokens', () => {
	const { FOCUS_FEATURE, focusAllow } = loadTs('src/inject/dom/focusAllow.ts');

	const hidden = (granted) => `hidden:${granted}`;
	assert.equal(
		focusAllow(null, {
			sandbox: null,
			target: 'https://b.test',
			self: 'https://a.test',
			pool: false,
			hidden,
		}),
		'hidden:true',
	);
	assert.equal(
		focusAllow(null, {
			sandbox: 'allow-scripts',
			target: 'https://b.test',
			self: 'https://a.test',
			pool: false,
			hidden,
		}),
		'hidden:false',
	);
	assert.equal(
		focusAllow('camera', {
			sandbox: null,
			target: 'https://b.test',
			self: 'https://a.test',
			pool: false,
			hidden,
		}),
		`camera; ${FOCUS_FEATURE} *`,
	);
	assert.equal(
		focusAllow('camera', {
			sandbox: 'allow-scripts',
			target: 'https://b.test',
			self: 'https://a.test',
			pool: false,
			hidden,
		}),
		'camera',
	);
	assert.equal(
		focusAllow(`${FOCUS_FEATURE} 'self'`, {
			sandbox: null,
			target: 'https://a.test',
			self: 'https://a.test',
			pool: false,
			hidden,
		}),
		`${FOCUS_FEATURE} 'src'`,
	);
	assert.equal(
		focusAllow(`${FOCUS_FEATURE} 'self'`, {
			sandbox: null,
			target: 'https://b.test',
			self: 'https://a.test',
			pool: false,
			hidden,
		}),
		`${FOCUS_FEATURE} 'none'`,
	);
	assert.equal(
		focusAllow(`${FOCUS_FEATURE} https://b.test https://*.bad.test`, {
			sandbox: null,
			target: 'https://b.test',
			self: 'https://a.test',
			pool: false,
			hidden,
		}),
		`${FOCUS_FEATURE} https://*.bad.test 'src'`,
	);
	assert.equal(
		focusAllow(`${FOCUS_FEATURE} *`, {
			sandbox: 'allow-scripts',
			target: null,
			self: 'https://a.test',
			pool: false,
			hidden,
		}),
		`${FOCUS_FEATURE} *`,
	);
	// Feature name is case-sensitive.
	assert.equal(
		focusAllow("FOCUS-WITHOUT-USER-ACTIVATION 'none'", {
			sandbox: null,
			target: 'https://b.test',
			self: 'https://a.test',
			pool: false,
			hidden,
		}),
		`FOCUS-WITHOUT-USER-ACTIVATION 'none'; ${FOCUS_FEATURE} *`,
	);
});
