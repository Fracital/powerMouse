import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as ClientHintsModule } from './src/inject/dom/modules/ClientHints.ts';
				export { default as FormQueryModule } from './src/inject/dom/modules/FormQuery.ts';
				export { openListeners } from './src/inject/dom/Client';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
		plugins: [
			{
				name: 'modules-stubs',
				setup(build) {
					const stubs = [
						[/transport\/messages$/, 'messages'],
						[/routeURL$/, 'routeURL'],
						[/inject\/Module$/, 'Module'],
						[/modules\/Proxy$/, 'Proxy'],
						[/Client$/, 'Client'],
						[/deferred$/, 'deferred'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							messages: `export const CLIENT_HINTS = 'clientHints';`,
							routeURL: `export const FORM_QUERY_NAME = '';`,
							Module: `
								export default class Module {
									constructor(client) { this.client = client; }
								}
							`,
							Proxy: `export default class ProxyModule {}`,
							Client: `
								export const openListeners = [];
								export default class DocumentClient {}
								export function addDocumentOpenListener(_g, fn) {
									openListeners.push(fn);
								}
							`,
							deferred: `
								export function deferred(name) {
									if (name === 'legacyFormQuery') {
										return (pairs) => 'legacy:' + pairs.map(([k, v]) => k + '=' + v).join('&');
									}
									throw new Error('unexpected deferred: ' + name);
								}
							`,
						};
						return { loader: 'js', contents: defs[args.path] ?? '' };
					});
				},
			},
		],
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

test('ClientHintsModule posts initial report, media changes, and top-level accept-ch only for routed clients', async () => {
	const { ClientHintsModule } = await loadModules();

	const makeMedia = (matches) => {
		const listeners = [];
		return {
			matches,
			addEventListener: (_t, fn) => listeners.push(fn),
			flip(next) {
				this.matches = next;
				for (const fn of listeners) fn();
			},
		};
	};
	const dark = makeMedia(true);
	const motion = makeMedia(false);
	const transparency = makeMedia(true);
	const posted = [];
	const winListeners = new Map();
	const timers = [];

	const global = {
		devicePixelRatio: 2,
		innerWidth: 1280,
		innerHeight: 720,
		matchMedia(q) {
			if (q.includes('color-scheme')) return dark;
			if (q.includes('motion')) return motion;
			return transparency;
		},
		addEventListener(type, fn) {
			let list = winListeners.get(type);
			if (!list) winListeners.set(type, (list = []));
			list.push(fn);
		},
		setTimeout(fn) {
			timers.push(fn);
			return timers.length;
		},
	};
	const client = {
		global,
		directory: '/stomp/abc/',
		nested: false,
		routedClient() {
			return client;
		},
		postToWorker: (msg) => posted.push(msg),
	};

	// Non-routed client sends nothing
	const unrouted = new ClientHintsModule({
		...client,
		routedClient: () => null,
	});
	unrouted.apply();
	assert.equal(posted.length, 0);

	new ClientHintsModule(client).apply();
	assert.equal(posted.length, 1);
	assert.deepEqual(posted[0].clientHints, {
		directory: '/stomp/abc/',
		dpr: 2,
		colorScheme: 'dark',
		reducedMotion: 'no-preference',
		reducedTransparency: 'reduce',
		viewport: [1280, 720],
	});

	// Media query change triggers a new report
	dark.flip(false);
	assert.equal(posted.length, 2);
	assert.equal(posted[1].clientHints.colorScheme, 'light');

	// reportAcceptCH schedules report on top-level documents only
	client.reportAcceptCH(['Sec-CH-UA']);
	assert.equal(timers.length, 1);
	timers.shift()();
	assert.deepEqual(posted[2].clientHints.accept, ['Sec-CH-UA']);

	client.nested = true;
	client.reportAcceptCH(['Sec-CH-UA-Mobile']);
	assert.equal(timers.length, 0);
});

test('FormQueryModule seals GET form fields on submit and ignores page FormData / POST / other encodings', async () => {
	const { FormQueryModule } = await loadModules();

	class FakeFile {
		constructor(name) {
			this.name = name;
		}
	}
	class FakeFormData {
		constructor(init = []) {
			this._entries = init.slice();
		}
		entries() {
			return this._entries.slice()[Symbol.iterator]();
		}
		delete(name) {
			this._entries = this._entries.filter(([k]) => k !== name);
		}
		append(name, value) {
			this._entries.push([name, value]);
		}
	}
	class FakeHTMLFormElement {
		constructor(attrs = {}) {
			this._attrs = attrs;
		}
		getAttribute(n) {
			return this._attrs[n] ?? null;
		}
		submit() {}
	}
	const winListeners = new Map();
	const global = {
		File: FakeFile,
		FormData: FakeFormData,
		HTMLFormElement: FakeHTMLFormElement,
		Element: {
			prototype: { getAttribute: FakeHTMLFormElement.prototype.getAttribute },
		},
		URLSearchParams,
		MessageChannel,
		addEventListener(type, fn) {
			let list = winListeners.get(type);
			if (!list) winListeners.set(type, (list = []));
			list.push(fn);
		},
		removeEventListener(type, fn) {
			const list = winListeners.get(type);
			if (!list) return;
			const i = list.indexOf(fn);
			if (i >= 0) list.splice(i, 1);
		},
	};
	const proxyModule = {
		wrapFunction(native, wrap, isCtor) {
			if (isCtor) {
				return new Proxy(native, {
					apply: (t, that, args) => wrap(t, that, args, undefined),
					construct: (t, args, newTarget) =>
						wrap(t, undefined, args, newTarget),
				});
			}
			return function (...args) {
				return wrap(native, this, args);
			};
		},
	};
	const client = {
		global,
		codec: { encode: (s) => `ENC(${s})` },
		formEncoding: (cs) =>
			cs === 'iso-8859-1' ? 'document' : cs === 'shift_jis' ? 'other' : 'utf8',
		legacyEncoder: () => ({}),
		getModule: () => proxyModule,
	};

	new FormQueryModule(client).apply();

	const fire = (type, ev) => {
		for (const fn of [...(winListeners.get(type) ?? [])]) fn(ev);
	};

	// GET form submission seals entries (File becomes its name)
	const getForm = new FakeHTMLFormElement({ method: 'get' });
	const fd = new FakeFormData([
		['q', 'hello world'],
		['f', new FakeFile('doc.txt')],
	]);
	fire('submit', { target: getForm, submitter: null });
	fire('formdata', { target: getForm, formData: fd });
	assert.deepEqual(fd._entries, [['', 'ENC(q=hello+world&f=doc.txt)']]);

	// POST form via submitter formmethod leaves FormData untouched
	const postFd = new FakeFormData([['a', '1']]);
	fire('submit', {
		target: getForm,
		submitter: { _attrs: { formmethod: 'POST' } },
	});
	fire('formdata', { target: getForm, formData: postFd });
	assert.deepEqual(postFd._entries, [['a', '1']]);

	// Legacy encoding uses deferred('legacyFormQuery')
	const legacyForm = new FakeHTMLFormElement({
		'accept-charset': 'iso-8859-1',
	});
	const legacyFd = new FakeFormData([['k', 'v']]);
	fire('submit', { target: legacyForm, submitter: null });
	fire('formdata', { target: legacyForm, formData: legacyFd });
	assert.deepEqual(legacyFd._entries, [['', 'ENC(legacy:k=v)']]);

	// 'other' encoding leaves FormData untouched
	const otherForm = new FakeHTMLFormElement({ 'accept-charset': 'shift_jis' });
	const otherFd = new FakeFormData([['k', 'v']]);
	fire('submit', { target: otherForm, submitter: null });
	fire('formdata', { target: otherForm, formData: otherFd });
	assert.deepEqual(otherFd._entries, [['k', 'v']]);

	// Page's own new FormData() leaves entries untouched
	const ownFd = new global.FormData([['p', '2']]);
	fire('submit', { target: getForm, submitter: null });
	assert.equal(ownFd._entries.length, 1);
});
