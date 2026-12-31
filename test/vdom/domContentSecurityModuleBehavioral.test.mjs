import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadContentSecurityModule(fakeGlobals) {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as ContentSecurityModule } from './src/inject/dom/modules/ContentSecurity.ts';
				export { defState } from './src/inject/dom/deferred';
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
				name: 'csp-stubs',
				setup(build) {
					const stubs = [
						[/transport\/messages$/, 'messages'],
						[/inject\/Module$/, 'Module'],
						[/modules\/Proxy$/, 'Proxy'],
						[/violationViews$/, 'violationViews'],
						[/Client$/, 'Client'],
						[/deferred$/, 'deferred'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							messages: `export const CSP_REPORT = 'cspReport';`,
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							Proxy: `
								export default class ProxyModule {}
								export function memberName(fn) { return fn._member || fn.name; }
							`,
							violationViews: `export function trustTaggedViolations() {}`,
							Client: `
								export default class DocumentClient {}
								export function addDocumentOpenListener() {}
							`,
							deferred: `
								export const defState = { shows: true };
								export function deferred(name) {
									if (name === 'violationShows') return () => defState.shows;
									if (name === 'violationURL') return (_c, v, k) => 'UNR(' + k + ':' + v + ')';
									if (name === 'violationSample') return (_c, _n, _t, _e, v) => 'SMP(' + v + ')';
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
	const saved = new Map();
	for (const [k, v] of Object.entries(fakeGlobals)) {
		saved.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
		Object.defineProperty(globalThis, k, {
			value: v,
			configurable: true,
			writable: true,
		});
	}
	try {
		return await import(
			`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
		);
	} finally {
		for (const [k, desc] of saved) {
			if (desc) Object.defineProperty(globalThis, k, desc);
			else delete globalThis[k];
		}
	}
}

const proxyModule = {
	wrapFunction: (native, wrap) =>
		function (...args) {
			return wrap(native, this, args);
		},
};

test('ContentSecurityModule filters violations, unroutes fields, relays CSP_REPORT, and hides internal nonce', async () => {
	class FakeElement {
		get localName() {
			return 'div';
		}
		getAttributeNames() {
			return [];
		}
		getAttribute() {
			return null;
		}
	}
	class FakeHTMLElement extends FakeElement {
		constructor(nonce = '') {
			super();
			this._nonce = nonce;
		}
		get nonce() {
			return this._nonce;
		}
	}
	class FakeSVGElement extends FakeHTMLElement {}
	class FakeEvent {
		constructor(target, trusted = true) {
			this._target = target;
			this._isTrusted = trusted;
			this.stopped = false;
		}
		get isTrusted() {
			return this._isTrusted;
		}
		get target() {
			return this._target;
		}
		stopImmediatePropagation() {
			this.stopped = true;
		}
	}
	class FakeViolationEvent extends FakeEvent {
		constructor(init = {}, trusted = true) {
			super(init.target ?? null, trusted);
			this._init = init;
		}
		get documentURI() {
			return this._init.documentURI ?? '';
		}
		get blockedURI() {
			return this._init.blockedURI ?? '';
		}
		get referrer() {
			return this._init.referrer ?? '';
		}
		get sourceFile() {
			return this._init.sourceFile ?? '';
		}
		get originalPolicy() {
			return this._init.originalPolicy ?? '';
		}
		get effectiveDirective() {
			return this._init.effectiveDirective ?? '';
		}
		get sample() {
			return this._init.sample ?? '';
		}
	}
	// Tag getter functions so memberName() returns the field name
	for (const key of [
		'documentURI',
		'blockedURI',
		'referrer',
		'sourceFile',
		'originalPolicy',
		'effectiveDirective',
	]) {
		Reflect.getOwnPropertyDescriptor(
			FakeViolationEvent.prototype,
			key,
		).get._member = key;
	}

	const { ContentSecurityModule, defState } = await loadContentSecurityModule({
		Element: FakeElement,
	});
	const winListeners = [];
	const swListeners = [];
	const reports = [];
	const parentReports = [];
	const global = {
		Event: FakeEvent,
		EventTarget: {
			prototype: {
				addEventListener: (type, fn, capture) => {
					if (type === 'securitypolicyviolation' && capture)
						winListeners.push(fn);
				},
			},
		},
		SecurityPolicyViolationEvent: FakeViolationEvent,
		HTMLElement: FakeHTMLElement,
		SVGElement: FakeSVGElement,
	};
	const client = {
		global,
		scriptNonce: 'INTERNAL_NONCE',
		violationViews: new WeakMap(),
		codeViolationTarget: new WeakMap(),
		pagePolicies: () => [{}],
		pagePolicyText: (v) => (v === 'browser-p' ? 'page-p' : null),
		onServiceWorkerMessage: (fn) => swListeners.push(fn),
		reportRefusal: (...args) => reports.push(args),
		parentClient: () => ({
			reportRefusal: (...args) => parentReports.push(args),
		}),
		getModule: () => proxyModule,
	};

	new ContentSecurityModule(client).apply();

	// Capture listener stops hidden trusted violation, lets untrusted pass
	defState.shows = false;
	const hiddenEv = new FakeViolationEvent({}, true);
	winListeners[0](hiddenEv);
	assert.equal(hiddenEv.stopped, true);
	const untrustedEv = new FakeViolationEvent({}, false);
	winListeners[0](untrustedEv);
	assert.equal(untrustedEv.stopped, false);

	// URL fields, originalPolicy, and sample getters transform values
	const ev = new FakeViolationEvent({
		documentURI: 'https://proxy.example/doc',
		blockedURI: 'inline',
		referrer: 'https://proxy.example/ref',
		sourceFile: 'https://proxy.example/app.js',
		originalPolicy: 'browser-p',
		sample: 'bad()',
	});
	assert.equal(ev.documentURI, 'UNR(documentURI:https://proxy.example/doc)');
	assert.equal(ev.blockedURI, 'inline');
	assert.equal(ev.referrer, 'UNR(referrer:https://proxy.example/ref)');
	assert.equal(ev.sourceFile, 'UNR(sourceFile:https://proxy.example/app.js)');
	assert.equal(ev.originalPolicy, 'page-p');
	assert.equal(ev.sample, 'SMP(bad())');

	// CSP_REPORT relays to self or parentClient, clamping times to 2
	swListeners[0]({
		cspReport: ['img-src', 'https://a.example/x.png', 'b', 5, false],
	});
	swListeners[0]({
		cspReport: ['frame-src', 'https://b.example/', 'c', 1, true],
	});
	assert.equal(reports.length, 1);
	assert.equal(reports[0][3], 2);
	assert.equal(parentReports.length, 1);
	assert.equal(parentReports[0][0], 'frame-src');

	// namesViolationTargets hooks Event.prototype.target lazily
	const nodeTarget = { id: 'script' };
	client.codeViolationTarget.set(ev, nodeTarget);
	assert.equal(ev.target, null);
	client.namesViolationTargets();
	assert.equal(ev.target, nodeTarget);

	// Internal scriptNonce hidden as '' on HTML & SVG elements
	assert.equal(new FakeHTMLElement('INTERNAL_NONCE').nonce, '');
	assert.equal(new FakeSVGElement('INTERNAL_NONCE').nonce, '');
	assert.equal(new FakeHTMLElement('page-nonce').nonce, 'page-nonce');
});
