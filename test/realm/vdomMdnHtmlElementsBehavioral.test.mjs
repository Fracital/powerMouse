import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..', '..');

function loadBundle() {
	const res = esbuild.buildSync({
		stdin: {
			contents: `
				export * from './src/vdom/mdnHtmlElements.ts';
				export { parseHTMLDocument, VirtualDocument } from './src/vdom/VirtualDOM.ts';
			`,
			loader: 'ts',
			resolveDir: ROOT,
		},
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
	});
	const mod = { exports: {} };
	const fn = new Function(
		'exports',
		'require',
		'module',
		res.outputFiles[0].text,
	);
	fn(mod.exports, require, mod);
	return mod.exports;
}

const api = loadBundle();

const ALL_FALSE = {
	badInput: false,
	customError: false,
	patternMismatch: false,
	rangeOverflow: false,
	rangeUnderflow: false,
	stepMismatch: false,
	tooLong: false,
	tooShort: false,
	typeMismatch: false,
	valueMissing: false,
};

test('mdnHtmlElements handles ValidityState, FileList, and AttributeTokenList', () => {
	const ok = new api.VirtualValidityState(() => ALL_FALSE);
	assert.equal(ok.valid, true);
	const bad = new api.VirtualValidityState(() => ({
		...ALL_FALSE,
		valueMissing: true,
	}));
	assert.equal(bad.valid, false);
	assert.equal(bad.valueMissing, true);

	const f1 = { name: 'a.txt', size: 3, type: 'text/plain' };
	const f2 = { name: 'b.png', size: 8, type: 'image/png' };
	const list = new api.VirtualFileList([f1, f2]);
	assert.equal(list.length, 2);
	assert.equal(list.item(1), f2);
	assert.equal(list.item(9), null);
	assert.deepEqual(Array.from(list), [f1, f2]);

	const doc = new api.VirtualDocument();
	const iframe = doc.createElement('iframe');
	const sandbox = new api.VirtualAttributeTokenList(
		iframe,
		'sandbox',
		api.SANDBOX_TOKENS,
	);
	sandbox.add('allow-scripts', 'allow-same-origin');
	assert.equal(sandbox.contains('allow-scripts'), true);
	assert.equal(sandbox.supports('allow-scripts'), true);
	assert.equal(sandbox.supports('bogus-token'), false);
	sandbox.remove('allow-same-origin');
	assert.equal(iframe.getAttribute('sandbox'), 'allow-scripts');
});

test('mdnHtmlElements collects form entries and serializes GET/POST submissions', () => {
	const doc = api.parseHTMLDocument(
		'<!doctype html><html><body>' +
			'<form action="/submit" method="get">' +
			'<input name="user" value="alice">' +
			'<input name="skip" value="no" disabled>' +
			'<input type="checkbox" name="agree" value="yes" checked>' +
			'</form></body></html>',
		'https://example.test/app/page',
	);
	const form = doc.querySelector('form');
	assert.ok(form);

	const entries = api.collectFormEntries(form);
	assert.deepEqual(entries, [
		['user', 'alice'],
		['agree', 'yes'],
	]);

	const getSub = api.serializeFormSubmission(form, null, doc.url);
	assert.equal(getSub.method, 'get');
	assert.equal(
		getSub.finalUrl,
		'https://example.test/submit?user=alice&agree=yes',
	);

	form.setAttribute('method', 'post');
	const postSub = api.serializeFormSubmission(form, null, doc.url);
	assert.equal(postSub.method, 'post');
	assert.equal(postSub.body, 'user=alice&agree=yes');
});
