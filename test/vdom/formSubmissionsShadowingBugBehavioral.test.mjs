import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadFormSubmissions() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { formSubmitted } from './src/inject/dom/formSubmissions.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
		plugins: [
			{
				name: 'form-submissions-stubs',
				setup(build) {
					const stubs = [
						[/urlShape$/, 'urlShape'],
						[/deferred$/, 'deferred'],
						[/links$/, 'links'],
						[/DOMHooks$/, 'DOMHooks'],
						[/MutationObserver$/, 'MutationObserver'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							urlShape: `export const withQuery = (url, q) => new URL(url.origin + url.pathname + q);`,
							deferred: `export const deferred = () => () => {};`,
							links: `export const baseTarget = () => '';`,
							DOMHooks: `
								export const nativeElement = {
									getAttribute(name) { return this._attrs?.[name] ?? null; },
									setAttribute(name, val) { (this._attrs ??= {})[name] = val; },
									removeAttribute(name) { if (this._attrs) delete this._attrs[name]; },
								};
							`,
							MutationObserver: `export const hookWrite = (_el, _names, fn) => fn();`,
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

test('formSubmitted: handles shadowed form.action and form.method via prototype getter or getAttribute fallback', async () => {
	const { formSubmitted } = await loadFormSubmissions();

	const jsStartsCalls = [];
	const sendCalls = [];
	class FakeHTMLFormElement {
		get action() {
			if (!(this instanceof FakeHTMLFormElement))
				throw new TypeError('Illegal invocation');
			return 'https://app.example/proto-submit';
		}
		get method() {
			if (!(this instanceof FakeHTMLFormElement))
				throw new TypeError('Illegal invocation');
			return 'POST';
		}
		getAttribute(name) {
			return this._attrs?.[name] ?? null;
		}
	}
	const client = {
		global: {
			document: {},
			FormData: class FakeFormData {
				[Symbol.iterator]() {
					return [][Symbol.iterator]();
				}
			},
			HTMLFormElement: FakeHTMLFormElement,
			setTimeout,
		},
		jsStarts(target, action) {
			jsStartsCalls.push({ target, action });
		},
		hopPolicies: () => null,
		pageRefusals: () => [],
		refusalURL: (_s, u) => u,
	};

	// 1. Named-property shadowing on an HTMLFormElement instance uses prototype getters.
	const shadowedProtoForm = new FakeHTMLFormElement();
	Object.defineProperties(shadowedProtoForm, {
		action: { value: { tagName: 'INPUT', name: 'action' }, configurable: true },
		method: { value: { tagName: 'INPUT', name: 'method' }, configurable: true },
		_attrs: {
			value: { action: 'https://app.example/attr-submit', method: 'get' },
			configurable: true,
		},
	});
	assert.doesNotThrow(() =>
		formSubmitted(
			client,
			(url) => sendCalls.push(url),
			shadowedProtoForm,
			null,
		),
	);
	assert.equal(jsStartsCalls[0].action, 'https://app.example/proto-submit');
	assert.equal(sendCalls[0], 'https://app.example/proto-submit');

	// 2. Plain shadowed form (prototype getter throws Illegal invocation) falls back to native getAttribute.
	const plainShadowedForm = {
		action: { tagName: 'INPUT', name: 'action' },
		method: { tagName: 'INPUT', name: 'method' },
		_attrs: { action: 'https://app.example/fallback', method: 'DIALOG' },
		getAttribute(name) {
			return this._attrs[name] ?? null;
		},
	};
	const resDialog = formSubmitted(
		client,
		(url) => sendCalls.push(url),
		plainShadowedForm,
		null,
	);
	// method="DIALOG" returns null without calling jsStarts or send.
	assert.equal(resDialog, null);
	assert.equal(jsStartsCalls.length, 1);

	// 3. Shadowed form with no action/method attributes defaults cleanly without throwing.
	const emptyShadowedForm = {
		action: { tagName: 'INPUT' },
		method: { tagName: 'INPUT' },
		_attrs: {},
		getAttribute() {
			return null;
		},
	};
	assert.doesNotThrow(() =>
		formSubmitted(
			client,
			(url) => sendCalls.push(url),
			emptyShadowedForm,
			null,
		),
	);
	assert.equal(jsStartsCalls[1].action, '');
});
