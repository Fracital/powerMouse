import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadFormQuery() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as FormQueryModule } from './src/inject/dom/modules/FormQuery.ts';
				export { FORM_QUERY_NAME } from './src/routeURL.ts';
				export { triggerDocumentOpen } from '../Client';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
		plugins: [
			{
				name: 'stub-deps',
				setup(build) {
					build.onResolve({ filter: /^\.\.\/\.\.\/modules\/Proxy$/ }, () => ({
						path: 'proxy-stub',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /^\.\.\/Client$/ }, () => ({
						path: 'client-stub',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /^\.\.\/deferred$/ }, () => ({
						path: 'deferred-stub',
						namespace: 'stub',
					}));
					build.onLoad({ filter: /^proxy-stub$/, namespace: 'stub' }, () => ({
						contents: `export default class ProxyModule {}`,
						loader: 'js',
					}));
					build.onLoad({ filter: /^client-stub$/, namespace: 'stub' }, () => ({
						contents: `
							const openListeners = new Map();
							export function addDocumentOpenListener(global, fn) {
								if (!openListeners.has(global)) openListeners.set(global, []);
								openListeners.get(global).push(fn);
							}
							export function triggerDocumentOpen(global) {
								for (const fn of openListeners.get(global) ?? []) fn();
							}
							export default class DocumentClient {}
						`,
						loader: 'js',
					}));
					build.onLoad(
						{ filter: /^deferred-stub$/, namespace: 'stub' },
						() => ({
							contents: `
							export const deferred = (name) => (pairs, encoder) => {
								if (name !== 'legacyFormQuery') throw new Error('unexpected ' + name);
								return 'LEGACY:' + encoder + ':' + pairs.map(([k, v]) => k + '=' + v).join('&');
							};
						`,
							loader: 'js',
						}),
					);
				},
			},
		],
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

function makeFixture({ encoding = 'utf-8' } = {}) {
	const listeners = new Map();
	const channels = [];
	let submitCalls = 0;

	class FakeFile {
		constructor(name) {
			this.name = name;
		}
	}

	class FakeElement {
		constructor(attrs = {}) {
			this._attrs = new Map(Object.entries(attrs));
		}
		getAttribute(name) {
			return this._attrs.get(name) ?? null;
		}
	}

	class FakeForm extends FakeElement {
		submit() {
			submitCalls++;
		}
	}

	class FakeFormData {
		constructor(initial = []) {
			if (initial === 'throw') throw new Error('fd-boom');
			this._entries = Array.isArray(initial)
				? initial.slice()
				: initial.entries;
			if (!Array.isArray(initial) && initial.fire) {
				emit('formdata', { target: initial.form, formData: this }, false);
			}
		}
		entries() {
			return this._entries[Symbol.iterator]();
		}
		delete(name) {
			this._entries = this._entries.filter(([k]) => k !== name);
		}
		append(name, value) {
			this._entries.push([name, value]);
		}
	}

	class FakeMessageChannel {
		constructor() {
			this.port1 = {
				onmessage: null,
				closed: false,
				close() {
					this.closed = true;
				},
			};
			this.port2 = {
				postMessage: () => {
					channels.push(this.port1);
				},
			};
		}
	}

	const global = {
		FormData: FakeFormData,
		HTMLFormElement: FakeForm,
		Element: FakeElement,
		File: FakeFile,
		URLSearchParams,
		MessageChannel: FakeMessageChannel,
		addEventListener(type, fn, capture = false) {
			const key = `${type}:${capture}`;
			if (!listeners.has(key)) listeners.set(key, []);
			listeners.get(key).push(fn);
		},
		removeEventListener(type, fn) {
			for (const [key, list] of listeners) {
				if (key.startsWith(`${type}:`)) {
					const idx = list.indexOf(fn);
					if (idx !== -1) list.splice(idx, 1);
				}
			}
		},
	};

	const proxyModule = {
		wrapFunction(target, handler, isCtor) {
			if (isCtor) {
				return function (...args) {
					return handler(target, this, args, new.target);
				};
			}
			return function (...args) {
				return handler(target, this, args);
			};
		},
	};

	const client = {
		global,
		codec: { encode: (s) => `ENC(${s})` },
		getModule: () => proxyModule,
		formEncoding: () => encoding,
		legacyEncoder: () => 'win1252',
	};

	const emit = (type, event, capture = false) => {
		const key = `${type}:${capture}`;
		for (const fn of (listeners.get(key) ?? []).slice()) fn(event);
	};

	return {
		client,
		global,
		FakeForm,
		FakeElement,
		FakeFile,
		FakeFormData,
		listeners,
		channels,
		emit,
		getSubmitCalls: () => submitCalls,
	};
}

test('FormQueryModule seals GET submissions, leaves page FormData alone, and handles File/legacy/other encodings', async () => {
	const { FormQueryModule, FORM_QUERY_NAME, triggerDocumentOpen } =
		await loadFormQuery();

	const fx = makeFixture();
	new FormQueryModule(fx.client).apply();

	// GET submission seals entries (with File serialized as its name).
	const form = new fx.FakeForm({ method: 'GET' });
	const data = new fx.FakeFormData([
		['q', 'hello world'],
		['f', new fx.FakeFile('photo.png')],
	]);
	fx.emit('submit', { target: form, submitter: null }, true);
	// Page's own new FormData() while armed is ignored (fires synchronously inside ctor), even after a throw.
	assert.throws(() => new fx.global.FormData('throw'), /fd-boom/);
	const pageFd = new fx.global.FormData({
		form,
		fire: true,
		entries: [['k', 'v']],
	});
	assert.deepEqual(pageFd._entries, [['k', 'v']]);
	assert.equal(data._entries.length, 2);

	// Actual submission formdata seals and deletes original keys.
	fx.emit('formdata', { target: form, formData: data }, false);
	assert.deepEqual(data._entries, [
		[FORM_QUERY_NAME, 'ENC(q=hello+world&f=photo.png)'],
	]);

	// submitter formmethod=post bypasses sealing.
	const postSub = new fx.FakeElement({ formmethod: 'POST' });
	const postData = new fx.FakeFormData([['a', '1']]);
	fx.emit('submit', { target: form, submitter: postSub }, true);
	fx.emit('formdata', { target: form, formData: postData }, false);
	assert.deepEqual(postData._entries, [['a', '1']]);

	// Cancelled submission disarms on MessageChannel turn.
	const cancelData = new fx.FakeFormData([['c', '2']]);
	fx.emit('submit', { target: form, submitter: null }, true);
	const lastPort = fx.channels[fx.channels.length - 1];
	lastPort.onmessage();
	assert.equal(lastPort.closed, true);
	fx.emit('formdata', { target: form, formData: cancelData }, false);
	assert.deepEqual(cancelData._entries, [['c', '2']]);

	// form.submit() arms GET forms directly.
	const directData = new fx.FakeFormData([['x', '9']]);
	form.submit();
	assert.equal(fx.getSubmitCalls(), 1);
	fx.emit('formdata', { target: form, formData: directData }, false);
	assert.deepEqual(directData._entries, [[FORM_QUERY_NAME, 'ENC(x=9)']]);

	// document.open() re-registers capture submit listener.
	const beforeOpen = fx.listeners.get('submit:true').length;
	triggerDocumentOpen(fx.global);
	assert.equal(fx.listeners.get('submit:true').length, beforeOpen + 1);

	// Legacy document encoding uses deferred('legacyFormQuery').
	const legacy = makeFixture({ encoding: 'document' });
	new FormQueryModule(legacy.client).apply();
	const legacyForm = new legacy.FakeForm({ method: 'get' });
	const legacyData = new legacy.FakeFormData([['k', 'v']]);
	legacy.emit('submit', { target: legacyForm, submitter: null }, true);
	legacy.emit('formdata', { target: legacyForm, formData: legacyData }, false);
	assert.deepEqual(legacyData._entries, [
		[FORM_QUERY_NAME, 'ENC(LEGACY:win1252:k=v)'],
	]);

	// 'other' encoding leaves formdata untouched.
	const other = makeFixture({ encoding: 'other' });
	new FormQueryModule(other.client).apply();
	const otherForm = new other.FakeForm({ method: 'get' });
	const otherData = new other.FakeFormData([['k', 'v']]);
	other.emit('submit', { target: otherForm, submitter: null }, true);
	other.emit('formdata', { target: otherForm, formData: otherData }, false);
	assert.deepEqual(otherData._entries, [['k', 'v']]);
});
