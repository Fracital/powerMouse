import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { DnrEngine } from './src/extensions/dnr/index.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	return import(url);
}

const mod = await loadBundle();

test('DnrEngine setExtensionActionOptions guards badge mode, validates tabId, persists only on change, and clamps count', async () => {
	const extId = 'f'.repeat(32);
	const persists = [];
	const badges = [];
	const engine = new mod.DnrEngine({
		validTab: (id) => id === 5,
		persist: (id, state) => persists.push({ id, badge: state.badge }),
		badge: (id, tab, count) => badges.push({ id, tab, count }),
	});
	engine.install({
		id: extId,
		staticRulesets: [],
		permissions: { declarativeNetRequest: true },
	});

	await assert.rejects(
		() =>
			engine.setExtensionActionOptions(extId, {
				tabUpdate: { tabId: 5, increment: 1 },
			}),
		/displaying action count as badge text/,
	);

	await engine.setExtensionActionOptions(extId, {
		displayActionCountAsBadgeText: true,
	});
	await engine.setExtensionActionOptions(extId, {
		displayActionCountAsBadgeText: true,
	});
	assert.equal(persists.length, 1);

	await assert.rejects(
		() =>
			engine.setExtensionActionOptions(extId, {
				tabUpdate: { tabId: 99, increment: 1 },
			}),
		/No tab with id: 99/,
	);

	await engine.setExtensionActionOptions(extId, {
		tabUpdate: { tabId: 5, increment: 3 },
	});
	await engine.setExtensionActionOptions(extId, {
		tabUpdate: { tabId: 5, increment: -10 },
	});
	assert.deepEqual(badges, [
		{ id: extId, tab: 5, count: 3 },
		{ id: extId, tab: 5, count: 0 },
	]);
});

test('DnrEngine isRegexSupported reports supported regexes and syntaxError', async () => {
	const engine = new mod.DnrEngine();
	assert.deepEqual(
		await engine.isRegexSupported({ regex: '^https://a\\.test' }),
		{
			isSupported: true,
		},
	);
	assert.deepEqual(await engine.isRegexSupported({ regex: 'a(?=b)' }), {
		isSupported: false,
		reason: 'syntaxError',
	});
});
