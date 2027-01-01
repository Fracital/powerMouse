import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = process.cwd();

async function loadFormSubmissions() {
	const stubPlugin = {
		name: 'form-submissions-stubs',
		setup(build) {
			build.onResolve({ filter: /^\.\/deferred$/ }, () => ({
				path: 'deferred-stub',
				namespace: 'stub',
			}));
			build.onLoad({ filter: /^deferred-stub$/, namespace: 'stub' }, () => ({
				contents: 'export const deferred = () => () => {};',
				loader: 'js',
			}));
			build.onResolve({ filter: /^\.\/links$/ }, () => ({
				path: 'links-stub',
				namespace: 'stub',
			}));
			build.onLoad({ filter: /^links-stub$/, namespace: 'stub' }, () => ({
				contents: 'export const baseTarget = () => null;',
				loader: 'js',
			}));
			build.onResolve({ filter: /^\.\/modules\/DOMHooks$/ }, () => ({
				path: 'dom-hooks-stub',
				namespace: 'stub',
			}));
			build.onLoad({ filter: /^dom-hooks-stub$/, namespace: 'stub' }, () => ({
				contents: `export const nativeElement = {
					getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; },
					setAttribute(k, v) { this.attrs.set(k, v); },
					removeAttribute(k) { this.attrs.delete(k); },
				};`,
				loader: 'js',
			}));
			build.onResolve({ filter: /^\.\/modules\/MutationObserver$/ }, () => ({
				path: 'mo-stub',
				namespace: 'stub',
			}));
			build.onLoad({ filter: /^mo-stub$/, namespace: 'stub' }, () => ({
				contents: 'export const hookWrite = (_el, _names, fn) => fn();',
				loader: 'js',
			}));
		},
	};
	const entry = path.join(ROOT, 'src/inject/dom/formSubmissions.ts');
	const result = await esbuild.build({
		stdin: {
			contents: `export { formSubmitted } from ${JSON.stringify(entry)};`,
			resolveDir: ROOT,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'browser',
		write: false,
		logLevel: 'silent',
		plugins: [stubPlugin],
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(dataUrl);
}

test('src/inject/dom/formSubmissions.ts handles dialog, submitter overrides, shadowed props, GET query, and CSP form-action', async () => {
	const { formSubmitted } = await loadFormSubmissions();

	const makeEl = (attrs = {}, extra = {}) => ({
		attrs: new Map(Object.entries(attrs)),
		hasAttribute(k) {
			return this.attrs.has(k);
		},
		getAttribute(k) {
			return this.attrs.has(k) ? this.attrs.get(k) : null;
		},
		...extra,
	});

	class FakeFormData {
		constructor(form, submitter) {
			this.entries = form._fields ?? [];
			if (submitter?.name)
				this.entries = [...this.entries, [submitter.name, submitter.value]];
		}
		[Symbol.iterator]() {
			return this.entries[Symbol.iterator]();
		}
	}

	const sent = [];
	const jsCalls = [];
	const timers = [];
	let policies = null;
	let refusals = [];
	const reported = [];
	const fakeGlobal = {
		document: {},
		FormData: FakeFormData,
		HTMLFormElement: {
			prototype: {
				get action() {
					return this.getAttribute('action') ?? '';
				},
				get method() {
					return this.getAttribute('method') ?? 'get';
				},
			},
		},
		setTimeout: (fn) => {
			timers.push(fn);
			return timers.length;
		},
	};
	const client = {
		global: fakeGlobal,
		jsStarts: (target, action) => jsCalls.push([target, action]),
		hopPolicies: () => policies,
		pageRefusals: () => refusals,
		refusalURL: (scheme, href, doc) =>
			`${scheme}://refuse.invalid/?u=${encodeURIComponent(href)}&d=${encodeURIComponent(doc)}`,
		reportRefusal: (dir, url) => reported.push([dir, url.href]),
	};
	const send = (...args) => sent.push(args);

	// method=dialog returns null without sending
	const dialogForm = makeEl(
		{ action: 'https://a.example/d', method: 'dialog' },
		{ action: 'https://a.example/d', method: 'dialog' },
	);
	assert.equal(formSubmitted(client, send, dialogForm, null), null);
	assert.equal(sent.length, 0);

	// Shadowed form.action/form.method falls back to HTMLFormElement.prototype getters
	const shadowedForm = makeEl(
		{ action: 'https://a.example/search', method: 'get', target: '_self' },
		{
			action: { nodeName: 'INPUT' },
			method: { nodeName: 'INPUT' },
			_fields: [['q', 'cats']],
		},
	);
	assert.equal(formSubmitted(client, send, shadowedForm, null), null);
	assert.deepEqual(sent, [
		['https://a.example/search?q=cats', undefined, undefined, ['_self', false]],
	]);

	// Submitter formaction/formmethod/formtarget override form
	sent.length = 0;
	const postSubmitter = makeEl(
		{
			formaction: 'https://b.example/post',
			formmethod: 'POST',
			formtarget: '_blank',
		},
		{
			formAction: 'https://b.example/post',
			formMethod: 'post',
		},
	);
	assert.equal(formSubmitted(client, send, shadowedForm, postSubmitter), null);
	assert.deepEqual(sent, [
		['https://b.example/post', undefined, undefined, ['_blank', false]],
	]);

	// Enforced form-action rewrites action to refusal URL and restore() reverts it
	sent.length = 0;
	policies = ['form-action https://ok.example'];
	refusals = [{ policy: { disposition: 'enforce' } }];
	const cspForm = makeEl(
		{ action: 'https://blocked.example/go', method: 'post' },
		{ action: 'https://blocked.example/go', method: 'post' },
	);
	const restore = formSubmitted(client, send, cspForm, null);
	assert.equal(typeof restore, 'function');
	assert.equal(sent.length, 0);
	assert.match(cspForm.getAttribute('action'), /^https:\/\/refuse\.invalid\//);
	restore();
	assert.equal(cspForm.getAttribute('action'), 'https://blocked.example/go');

	// javascript: URL triggers jsStarts and does not send
	jsCalls.length = 0;
	const jsForm = makeEl(
		{ action: 'javascript:void(0)', method: 'get' },
		{ action: 'javascript:void(0)', method: 'get' },
	);
	assert.equal(formSubmitted(client, send, jsForm, null), null);
	assert.deepEqual(jsCalls, [[null, 'javascript:void(0)']]);
	assert.equal(sent.length, 0);
});
