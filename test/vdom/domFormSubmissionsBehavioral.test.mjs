import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleFormSubmissions() {
	const result = await esbuild.build({
		entryPoints: [path.join(repoRoot, 'src/inject/dom/formSubmissions.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-deps',
				setup(build) {
					build.onResolve({ filter: /^\.\/deferred$/ }, () => ({
						path: 'stub-deferred',
						namespace: 'stub-deferred',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-deferred' }, () => ({
						contents: `
							export const __noted = [];
							export function deferred(name) {
								if (name === 'noteFormSite') {
									return (_client, href, target) => __noted.push({ href, target });
								}
								throw new Error('unexpected deferred: ' + name);
							}
						`,
						loader: 'js',
					}));
					build.onResolve({ filter: /^\.\/modules\/DOMHooks$/ }, () => ({
						path: 'stub-domhooks',
						namespace: 'stub-domhooks',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-domhooks' }, () => ({
						contents: `
							export const nativeElement = {
								getAttribute(name) {
									return Object.prototype.hasOwnProperty.call(this._attrs, name)
										? this._attrs[name]
										: null;
								},
								setAttribute(name, value) {
									this._attrs[name] = value;
								},
								removeAttribute(name) {
									delete this._attrs[name];
								},
							};
						`,
						loader: 'js',
					}));
					build.onResolve(
						{ filter: /^\.\/modules\/MutationObserver$/ },
						() => ({
							path: 'stub-mo',
							namespace: 'stub-mo',
						}),
					);
					build.onLoad({ filter: /.*/, namespace: 'stub-mo' }, () => ({
						contents: `
							export function hookWrite(_owner, _names, fn) {
								return fn();
							}
						`,
						loader: 'js',
					}));
				},
			},
		],
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`
	);
}

function makeElement(attrs = {}) {
	return {
		_attrs: { ...attrs },
		hasAttribute(name) {
			return Object.prototype.hasOwnProperty.call(this._attrs, name);
		},
		getAttribute(name) {
			return this.hasAttribute(name) ? this._attrs[name] : null;
		},
	};
}

function makeClient({
	baseTargetVal = null,
	formDataEntries = [],
	policies = null,
	refusals = [],
} = {}) {
	const jsCalls = [];
	const refusalCalls = [];
	const reported = [];
	const client = {
		global: {
			document: {
				querySelector(sel) {
					if (sel === 'base[target]' && baseTargetVal !== null) {
						return { getAttribute: () => baseTargetVal };
					}
					return null;
				},
			},
			FormData: class {
				constructor() {
					return formDataEntries;
				}
			},
		},
		jsStarts(target, action, event, owner) {
			jsCalls.push({ target, action, event, owner });
		},
		hopPolicies() {
			return policies;
		},
		pageRefusals() {
			return refusals;
		},
		refusalURL(scheme, href, noHash) {
			refusalCalls.push({ scheme, href, noHash });
			return `https://refused.invalid/${encodeURIComponent(noHash)}`;
		},
		reportRefusal(dir, url) {
			reported.push({ dir, href: url.href });
		},
	};
	return { client, jsCalls, refusalCalls, reported };
}

test('formSubmitted skips dialog method and non-http(s) actions after jsStarts', async () => {
	const { formSubmitted } = await bundleFormSubmissions();
	const sent = [];
	const send = (...args) => sent.push(args);

	const { client, jsCalls } = makeClient({ baseTargetVal: '_parent' });
	const dialogForm = Object.assign(makeElement(), {
		action: 'https://a.test/submit',
		method: 'DIALOG',
	});
	assert.equal(formSubmitted(client, send, dialogForm, null), null);
	assert.equal(jsCalls.length, 0);
	assert.equal(sent.length, 0);

	const jsForm = Object.assign(makeElement(), {
		action: 'javascript:void(0)',
		method: 'get',
	});
	assert.equal(formSubmitted(client, send, jsForm, null), null);
	assert.equal(jsCalls.length, 1);
	assert.equal(jsCalls[0].target, '_parent');
	assert.equal(jsCalls[0].action, 'javascript:void(0)');
	assert.equal(sent.length, 0);
});

test('formSubmitted appends GET query via FormData and sends hint', async () => {
	const { formSubmitted } = await bundleFormSubmissions();
	const sent = [];
	const send = (...args) => sent.push(args);

	const { client } = makeClient({ formDataEntries: [['q', 'hello world']] });
	const form = Object.assign(makeElement({ target: '_blank' }), {
		action: 'https://search.test/find#top',
		method: 'GET',
	});

	assert.equal(formSubmitted(client, send, form, null), null);
	assert.deepEqual(sent, [
		[
			'https://search.test/find?q=hello+world#top',
			undefined,
			undefined,
			['_blank', false],
		],
	]);

	// Empty GET form submits with trailing `?`
	const { client: emptyClient } = makeClient({ formDataEntries: [] });
	const emptyForm = Object.assign(makeElement(), {
		action: 'https://search.test/empty',
		method: 'get',
	});
	assert.equal(formSubmitted(emptyClient, send, emptyForm, null), null);
	assert.equal(sent[1][0], 'https://search.test/empty?');
});

test('formSubmitted enforces form-action refusal and restores submitter formaction', async () => {
	const { formSubmitted } = await bundleFormSubmissions();
	const sent = [];
	const send = (...args) => sent.push(args);

	const policies = [{ disposition: 'enforce' }];
	const { client, refusalCalls } = makeClient({
		policies,
		refusals: [{ policy: { disposition: 'enforce' } }],
	});
	const form = Object.assign(makeElement({ action: 'https://ok.test/a' }), {
		action: 'https://ok.test/a',
		method: 'post',
	});
	const submitter = Object.assign(
		makeElement({
			formaction: 'https://blocked.test/post#sec',
			formmethod: 'post',
			formtarget: 'named',
		}),
		{
			formAction: 'https://blocked.test/post#sec',
			formMethod: 'post',
		},
	);

	const restore = formSubmitted(client, send, form, submitter);
	assert.equal(typeof restore, 'function');
	assert.equal(sent.length, 0);
	assert.deepEqual(refusalCalls, [
		{
			scheme: 'https',
			href: 'https://blocked.test/post#sec',
			noHash: 'https://blocked.test/post',
		},
	]);
	assert.equal(
		submitter._attrs.formaction,
		'https://refused.invalid/https%3A%2F%2Fblocked.test%2Fpost',
	);

	restore();
	assert.equal(submitter._attrs.formaction, 'https://blocked.test/post#sec');

	// Wait a tick so the scheduled setTimeout doesn't linger
	await new Promise((r) => setTimeout(r, 10));
});

test('formSubmitted reports report-only refusal unless event is cancelled', async () => {
	const { formSubmitted } = await bundleFormSubmissions();
	const sent = [];
	const send = (...args) => sent.push(args);

	const policies = [{ disposition: 'report' }];
	const { client, reported } = makeClient({ policies, refusals: [] });
	const form = Object.assign(makeElement(), {
		action: 'https://report.test/go',
		method: 'post',
	});

	formSubmitted(client, send, form, null, { defaultPrevented: false });
	formSubmitted(client, send, form, null, { defaultPrevented: true });
	assert.equal(sent.length, 2);
	assert.deepEqual(sent[0][2], { policies });

	await new Promise((r) => setTimeout(r, 15));
	assert.deepEqual(reported, [
		{ dir: 'form-action', href: 'https://report.test/go' },
	]);
});

test('formSubmitted ignores invalid action URLs without throwing', async () => {
	const { formSubmitted } = await bundleFormSubmissions();
	const sent = [];
	const { client } = makeClient();
	const badForm = Object.assign(makeElement(), {
		action: 'not a valid url',
		method: 'post',
	});
	assert.equal(
		formSubmitted(client, (...a) => sent.push(a), badForm, null),
		null,
	);
	assert.equal(sent.length, 0);
});
