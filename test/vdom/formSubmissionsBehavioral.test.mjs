import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadFormSubmissions() {
	const result = await esbuild.build({
		entryPoints: ['src/inject/dom/formSubmissions.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
		plugins: [
			{
				name: 'stub-dom-deps',
				setup(build) {
					build.onResolve({ filter: /^\.\/deferred$/ }, () => ({
						path: 'deferred-stub',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /^\.\/modules\/DOMHooks$/ }, () => ({
						path: 'domhooks-stub',
						namespace: 'stub',
					}));
					build.onResolve(
						{ filter: /^\.\/modules\/MutationObserver$/ },
						() => ({
							path: 'mo-stub',
							namespace: 'stub',
						}),
					);
					build.onLoad(
						{ filter: /^deferred-stub$/, namespace: 'stub' },
						() => ({
							contents: `
							export const deferred = (name) => (client, ...args) => {
								client._deferredCalls.push([name, ...args]);
							};
						`,
							loader: 'js',
						}),
					);
					build.onLoad(
						{ filter: /^domhooks-stub$/, namespace: 'stub' },
						() => ({
							contents: `
							export const nativeElement = {
								getAttribute(name) { return this._attrs.get(name) ?? null; },
								setAttribute(name, value) { this._attrs.set(name, String(value)); },
								removeAttribute(name) { this._attrs.delete(name); },
							};
						`,
							loader: 'js',
						}),
					);
					build.onLoad({ filter: /^mo-stub$/, namespace: 'stub' }, () => ({
						contents: `
							export const hookWrite = (_el, _names, fn) => fn();
						`,
						loader: 'js',
					}));
				},
			},
		],
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

function makeForm({
	action = 'https://example.com/search',
	method = 'get',
	attrs = {},
	fields = [],
} = {}) {
	const map = new Map(Object.entries(attrs));
	return {
		action,
		method,
		_attrs: map,
		_fields: fields,
		hasAttribute: (name) => map.has(name),
		getAttribute: (name) => map.get(name) ?? null,
	};
}

function makeSubmitter({
	formAction,
	formMethod,
	formTarget,
	attrs = {},
} = {}) {
	const map = new Map(Object.entries(attrs));
	return {
		formAction,
		formMethod,
		_attrs: map,
		hasAttribute: (name) => map.has(name),
		getAttribute: (name) => map.get(name) ?? formTarget ?? null,
	};
}

function makeClient({
	policies = null,
	refusals = [],
	baseTarget = null,
} = {}) {
	const jsCalls = [];
	const deferredCalls = [];
	const reports = [];
	const timers = [];
	const origSetTimeout = globalThis.setTimeout;
	class FakeFormData {
		constructor(form, submitter) {
			this.entries = form._fields.slice();
			if (submitter?._attrs.has('name')) {
				this.entries.push([
					submitter._attrs.get('name'),
					submitter._attrs.get('value') ?? '',
				]);
			}
		}
		[Symbol.iterator]() {
			return this.entries[Symbol.iterator]();
		}
	}
	const client = {
		_deferredCalls: deferredCalls,
		global: {
			FormData: FakeFormData,
			document: {
				querySelector: (sel) =>
					sel === 'base[target]' && baseTarget
						? { getAttribute: () => baseTarget }
						: null,
			},
			setTimeout(fn, delay) {
				timers.push({ fn, delay });
				return timers.length;
			},
		},
		jsStarts(...args) {
			jsCalls.push(args);
		},
		hopPolicies() {
			return policies;
		},
		pageRefusals() {
			return refusals;
		},
		refusalURL(scheme, full, base) {
			return `${scheme}://refused.invalid/?u=${encodeURIComponent(base || full)}`;
		},
		reportRefusal(dir, url) {
			reports.push([dir, url.href]);
		},
	};
	return { client, jsCalls, deferredCalls, reports, timers, origSetTimeout };
}

test('formSubmitted handles dialog, non-http, invalid URL, GET query serialization, and submitter overrides', async () => {
	const { formSubmitted } = await loadFormSubmissions();
	const sent = [];
	const send = (...args) => sent.push(args);

	const { client, jsCalls } = makeClient({ baseTarget: '_parent' });

	// dialog method returns null and sends nothing.
	assert.equal(
		formSubmitted(client, send, makeForm({ method: 'dialog' }), null),
		null,
	);
	assert.equal(
		formSubmitted(
			client,
			send,
			makeForm({ method: 'get' }),
			makeSubmitter({ formMethod: 'DIALOG', attrs: { formmethod: 'DIALOG' } }),
		),
		null,
	);
	assert.equal(sent.length, 0);

	// javascript: action triggers jsStarts and returns null.
	const jsForm = makeForm({ action: 'javascript:void(0)' });
	assert.equal(formSubmitted(client, send, jsForm, null), null);
	assert.equal(jsCalls[0][0], '_parent');
	assert.equal(jsCalls[0][1], 'javascript:void(0)');
	assert.equal(jsCalls[0][3], jsForm);
	assert.equal(sent.length, 0);

	// Invalid URL returns null safely.
	assert.equal(
		formSubmitted(client, send, makeForm({ action: 'http://[' }), null),
		null,
	);
	assert.equal(sent.length, 0);

	// GET form with fields and empty GET form (trailing '?').
	formSubmitted(
		client,
		send,
		makeForm({
			action: 'https://example.com/s',
			fields: [['q', 'hello world']],
		}),
		null,
	);
	assert.equal(sent[0][0], 'https://example.com/s?q=hello+world');
	assert.deepEqual(sent[0][3], [null, false]);

	formSubmitted(
		client,
		send,
		makeForm({ action: 'https://example.com/empty' }),
		null,
	);
	assert.equal(sent[1][0], 'https://example.com/empty?');

	// Submitter formaction/formmethod/formtarget override form values.
	const sub = makeSubmitter({
		formAction: 'https://override.example/post',
		formMethod: 'post',
		attrs: {
			formaction: 'https://override.example/post',
			formmethod: 'post',
			formtarget: '_blank',
		},
	});
	formSubmitted(
		client,
		send,
		makeForm({ action: 'https://example.com/s' }),
		sub,
	);
	assert.equal(sent[2][0], 'https://override.example/post');
	assert.deepEqual(sent[2][3], ['_blank', false]);
});

test('formSubmitted enforces form-action CSP with restore and reports report-only violations unless cancelled', async () => {
	const { formSubmitted } = await loadFormSubmissions();
	const sent = [];
	const send = (...args) => sent.push(args);

	const origSetTimeout = globalThis.setTimeout;
	const scheduled = [];
	globalThis.setTimeout = (fn, delay) => {
		scheduled.push({ fn, delay });
		return scheduled.length;
	};
	try {
		// Enforced policy rewrites action to refusal URL and restore puts original back.
		const enforced = makeClient({
			policies: [{ disposition: 'enforce' }],
			refusals: [{ policy: { disposition: 'enforce' } }],
		});
		const form = makeForm({
			action: 'https://blocked.example/submit#frag',
			method: 'post',
			attrs: { action: 'https://blocked.example/submit#frag' },
		});
		const restore = formSubmitted(enforced.client, send, form, null);
		assert.equal(typeof restore, 'function');
		assert.equal(sent.length, 0);
		assert.match(form._attrs.get('action'), /^https:\/\/refused\.invalid\//);
		assert.deepEqual(enforced.deferredCalls, [
			['noteFormSite', 'https://blocked.example/submit#frag', null],
		]);
		restore();
		assert.equal(
			form._attrs.get('action'),
			'https://blocked.example/submit#frag',
		);

		// Enforced policy when attribute was originally absent removes it on restore.
		const formNoAttr = makeForm({
			action: 'https://blocked.example/noattr',
			method: 'post',
		});
		const restoreNoAttr = formSubmitted(
			enforced.client,
			send,
			formNoAttr,
			null,
		);
		assert.equal(formNoAttr._attrs.has('action'), true);
		restoreNoAttr();
		assert.equal(formNoAttr._attrs.has('action'), false);

		// Report-only policy sends the hint and reports only if event is not defaultPrevented.
		const ro = makeClient({
			policies: [{ disposition: 'report' }],
			refusals: [{ policy: { disposition: 'report' } }],
		});
		scheduled.length = 0;
		const cancelled = { defaultPrevented: true };
		formSubmitted(
			ro.client,
			send,
			makeForm({ action: 'https://ro.example/a', method: 'post' }),
			null,
			cancelled,
		);
		assert.equal(sent.length, 1);
		assert.deepEqual(sent[0][2], { policies: [{ disposition: 'report' }] });
		scheduled[0].fn();
		assert.equal(ro.reports.length, 0);

		scheduled.length = 0;
		formSubmitted(
			ro.client,
			send,
			makeForm({ action: 'https://ro.example/b', method: 'post' }),
			null,
			{ defaultPrevented: false },
		);
		scheduled[0].fn();
		assert.deepEqual(ro.reports, [['form-action', 'https://ro.example/b']]);
	} finally {
		globalThis.setTimeout = origSetTimeout;
	}
});
