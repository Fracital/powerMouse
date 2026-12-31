import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadApi() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { buildChrome } from './src/extensions/runtime/api.ts';
				export { useNatives } from './src/extensions/runtime/natives.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const dataUrl = `data:text/javascript;base64,${Buffer.from(
		result.outputFiles[0].text,
	).toString('base64')}`;
	return import(dataUrl);
}

function makeCtx(kind, manifest, permissions) {
	return {
		id: `ctx-${kind}`,
		kind,
		invalidated: false,
		ext: { id: 'a'.repeat(32), name: 'Ext', manifest, permissions },
		events: new Map(),
		peers: new Map(),
		lastError: undefined,
		lastErrorChecked: false,
		sync: (fn) => fn,
		method(run, opts = {}) {
			return (...args) =>
				Promise.resolve()
					.then(() => run(...args))
					.then((v) => (opts.voidResult ? undefined : v));
		},
		event: (name) => ({ api: { name }, dispatch: () => {} }),
		on: () => {},
		hub: async () => undefined,
		worker: async () => undefined,
		presence: () => ({
			ctx: 'c',
			kind,
			tabId: 1,
			frameId: 0,
			url: 'https://a.invalid/',
		}),
	};
}

test('buildChrome gates content namespaces on invalidation and wires MV3/MV2/userScripts aliases', async () => {
	const { buildChrome, useNatives } = await loadApi();
	useNatives({
		Promise,
		JSON,
		Error,
		TypeError,
		Reflect,
		defineProperty: Object.defineProperty,
		ownKeys: Reflect.ownKeys,
		setTimeout,
		clearTimeout,
	});

	// Content script: read before invalidation persists; unread returns undefined after.
	const csCtx = makeCtx('content', { manifest_version: 3 }, []);
	const csChrome = buildChrome(csCtx);
	assert.equal(csChrome.dom.openOrClosedShadowRoot({ shadowRoot: 'sr' }), 'sr');
	assert.equal(csChrome.dom.openOrClosedShadowRoot({}), null);
	assert.ok(csChrome.runtime);
	csCtx.invalidated = true;
	assert.ok(csChrome.runtime);
	assert.equal(csChrome.storage, undefined);

	// MV3 with userScripts & contextMenus & custom permission stub.
	const mv3 = buildChrome(
		makeCtx('background', { manifest_version: 3 }, [
			'userScripts',
			'contextMenus',
			'declarativeContent',
			'webNavigation',
		]),
	);
	assert.ok(mv3.action);
	assert.ok(mv3.scripting);
	assert.ok(mv3.offscreen);
	assert.ok(mv3.declarativeContent);
	assert.ok(mv3.webNavigation);
	assert.equal(mv3.menus, mv3.contextMenus);

	await assert.rejects(
		() => mv3.userScripts.execute({ target: { tabId: 1 }, js: [] }),
		/At least one js source is required/,
	);
	await assert.rejects(
		() =>
			mv3.userScripts.execute({
				target: { tabId: 1 },
				js: [{ code: '1' }, { file: 'a.js' }],
			}),
		/all code or all files/,
	);

	// MV2 exposes browserAction and pageAction when manifest.page_action is set.
	const mv2 = buildChrome(
		makeCtx('background', { manifest_version: 2, page_action: {} }, []),
	);
	assert.ok(mv2.browserAction);
	assert.ok(mv2.pageAction);
	assert.equal(mv2.action, undefined);
	assert.equal(mv2.offscreen, undefined);
});
