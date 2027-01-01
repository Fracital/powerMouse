import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const esbuild = require('esbuild');
const rootDir = fileURLToPath(new URL('../..', import.meta.url));

async function loadModules() {
	const dir = mkdtempSync(join(tmpdir(), 'stomp-animhref-indexrule-'));
	try {
		const out = join(dir, 'bundle.mjs');
		const routeStub = join(dir, 'routeURL.mjs');
		writeFileSync(
			routeStub,
			`export function routeBinary(u) { return 'bin:' + u.url.href; }\n`,
		);
		const entry = join(dir, 'entry.mjs');
		writeFileSync(
			entry,
			`
export { animatedHref } from ${JSON.stringify(join(rootDir, 'src/inject/dom/animatedHref.ts'))};
export * from ${JSON.stringify(join(rootDir, 'src/extensions/dnr/indexRule.ts'))};
`,
		);
		await esbuild.build({
			entryPoints: [entry],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: out,
			plugins: [
				{
					name: 'stubs',
					setup(build) {
						build.onResolve({ filter: /\.\.\/\.\.\/routeURL$/ }, () => ({
							path: routeStub,
						}));
					},
				},
			],
		});
		return await import(pathToFileURL(out).href);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test('animatedHref routes values list, preserves fragments, and distinguishes link vs binary vs javascript', async () => {
	const { animatedHref } = await loadModules();

	const makeEl = (attrs, targetEl) => {
		const map = new Map(Object.entries(attrs));
		const og = new Map();
		return {
			map,
			og,
			parentElement: targetEl,
			getAttribute: (k) => map.get(k) ?? null,
			hasAttribute: (k) => map.has(k),
			setAttribute: (k, v) => map.set(k, v),
			setAttributeOG: (k, v) => og.set(k, v),
			getRootNode: () => ({ getElementById: () => null }),
		};
	};

	const ctx = (animatedValues) => ({
		moduleClient: { linkRoute: (u) => `link:${u.url.href}` },
		pageURL: (v) => ({ url: new URL(v, 'https://app.example/') }),
		animatedValues,
		xlinkName: () => 'xlink:href',
		ANIMATED: ['values', 'to'],
	});

	// <a> target uses linkRoute, fragment stays untouched
	const linkMap = new Map();
	const aEl = makeEl(
		{ values: '/one;#keep;https://other.example/two' },
		{ localName: 'a' },
	);
	animatedHref(aEl, ctx(linkMap));
	assert.equal(
		aEl.getAttribute('values'),
		'link:https://app.example/one;#keep;link:https://other.example/two',
	);
	assert.equal(aEl.og.get('values'), '/one;#keep;https://other.example/two');
	assert.equal(linkMap.get('link:https://app.example/one'), '/one');

	// non-link target uses routeBinary, except javascript: which uses linkRoute
	const imgMap = new Map();
	const imgEl = makeEl(
		{ values: '/pic.png;javascript:void(0)' },
		{ localName: 'image' },
	);
	animatedHref(imgEl, ctx(imgMap));
	assert.equal(
		imgEl.getAttribute('values'),
		'bin:https://app.example/pic.png;link:javascript:void(0)',
	);
});

test('dnr indexRule covers methodBit, isSafeAction, indexPriority, and session/domain validation', async () => {
	const mod = await loadModules();

	assert.equal(mod.methodBit(false, 'POST'), mod.METHOD_NON_HTTP);
	assert.equal(mod.methodBit(true, undefined), mod.METHOD_GET);
	assert.equal(mod.methodBit(true, 'Post'), mod.METHOD_POST);
	assert.equal(mod.methodBit(true, 'other'), mod.METHOD_OTHER_HTTP);
	assert.equal(mod.methodBit(true, 'PROPFIND'), mod.METHOD_OTHER_HTTP);

	assert.equal(mod.isSafeAction('block'), true);
	assert.equal(mod.isSafeAction('allow'), true);
	assert.equal(mod.isSafeAction('allowAllRequests'), true);
	assert.equal(mod.isSafeAction('upgradeScheme'), true);
	assert.equal(mod.isSafeAction('redirect'), false);
	assert.equal(mod.isSafeAction('modifyHeaders'), false);

	// 32-bit wrap at 2^24
	assert.equal(
		mod.indexPriority(1, 'allow'),
		((1 << 8) | mod.ACTION_RANK.allow) >>> 0,
	);
	assert.equal(mod.indexPriority(2 ** 24, 'block'), mod.ACTION_RANK.block);

	const ok = mod.indexRule(
		{
			id: 1,
			priority: 2,
			action: { type: 'block' },
			condition: { urlFilter: '||Ads.Test^' },
		},
		{ extensionBase: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/' },
	);
	assert.equal(ok.ok, true);
	assert.equal(ok.rule.pattern, 'ads.test^');

	const tabNonSession = mod.indexRule(
		{
			id: 2,
			action: { type: 'block' },
			condition: { urlFilter: 'ad', tabIds: [1] },
		},
		{ extensionBase: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/' },
	);
	assert.equal(tabNonSession.ok, false);
	assert.equal(tabNonSession.error, 'ERROR_TAB_IDS_ON_NON_SESSION_RULE');

	const tabSession = mod.indexRule(
		{
			id: 3,
			action: { type: 'block' },
			condition: { urlFilter: 'ad', tabIds: [1] },
		},
		{
			extensionBase: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/',
			session: true,
		},
	);
	assert.equal(tabSession.ok, true);

	const nonAscii = mod.indexRule(
		{
			id: 4,
			action: { type: 'block' },
			condition: { requestDomains: ['bücher.example'] },
		},
		{ extensionBase: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/' },
	);
	assert.equal(nonAscii.ok, false);
	assert.ok(nonAscii.error);
});
