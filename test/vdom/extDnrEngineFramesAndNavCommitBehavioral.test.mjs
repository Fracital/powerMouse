import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { DnrEngine, compileStatic } from './src/extensions/dnr/index.ts';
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

test('DnrEngine propagates allowAllRequests on navigation commit and frame create/remove, skipping error pages', () => {
	const extId = 'b'.repeat(32);
	const compiled = mod.compileStatic(
		[
			{
				id: 1,
				priority: 5,
				action: { type: 'allowAllRequests' },
				condition: {
					urlFilter: '||safe.example^',
					resourceTypes: ['main_frame'],
				},
			},
			{
				id: 2,
				priority: 3,
				action: { type: 'block' },
				condition: { urlFilter: '||ads.example^' },
			},
		],
		{
			extensionBase: `chrome-extension://${extId}/`,
			path: 'rules.json',
		},
	);
	assert.equal(compiled.error, undefined);

	const engine = new mod.DnrEngine();
	engine.install({
		id: extId,
		staticRulesets: [{ id: 'rs1', enabled: true, ruleset: compiled.ruleset }],
		permissions: { declarativeNetRequest: true },
	});

	engine.onNavigationCommitted({
		frame: 'root',
		parent: null,
		url: 'https://safe.example/home',
		tabId: 1,
	});
	engine.onFrameCreated('child', 'root');

	const allowed = engine.beforeRequest({
		url: 'https://ads.example/ad.js',
		type: 'script',
		tabId: 1,
		frame: 'child',
		topUrl: 'https://safe.example/home',
	});
	assert.equal(allowed.outcome.type, 'none');
	assert.equal(allowed.state.actions[0]?.type, 'allowAllRequests');

	// Committing an error page drops the root allowAllRequests action.
	engine.onNavigationCommitted({
		frame: 'root',
		parent: null,
		url: 'https://safe.example/home',
		tabId: 1,
		errorPage: true,
	});
	const blockedRoot = engine.beforeRequest({
		url: 'https://ads.example/ad.js',
		type: 'script',
		tabId: 1,
		frame: 'root',
		topUrl: 'https://safe.example/home',
	});
	assert.equal(blockedRoot.outcome.type, 'block');

	// Removing child frame drops its inherited allowAllRequests state.
	engine.onFrameRemoved('child');
	const blockedChild = engine.beforeRequest({
		url: 'https://ads.example/ad.js',
		type: 'script',
		tabId: 1,
		frame: 'child',
		topUrl: 'https://safe.example/home',
	});
	assert.equal(blockedChild.outcome.type, 'block');
});
