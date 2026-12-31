import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					ExtensionMatcher,
					Params,
					STAGE_BEFORE_REQUEST,
					isMainFrame,
					topHostOf,
				} from './src/extensions/dnr/match.ts';
				export { ELEMENT_MAIN_FRAME, ELEMENT_SCRIPT } from './src/extensions/dnr/indexRule.ts';
				export { indexRule } from './src/extensions/dnr/indexRule.ts';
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

test('topHostOf and isMainFrame handle main_frame, subresource, and invalid URLs', () => {
	assert.equal(
		mod.topHostOf({
			url: 'https://sub.example.com/page',
			type: 'main_frame',
			method: 'GET',
		}),
		'sub.example.com',
	);
	assert.equal(
		mod.topHostOf({
			url: 'not a valid url',
			type: 'main_frame',
			method: 'GET',
		}),
		'',
	);
	assert.equal(
		mod.topHostOf({
			url: 'https://cdn.other.test/app.js',
			type: 'script',
			method: 'GET',
			topUrl: 'https://top.example.com/index.html',
			initiator: 'https://init.example.com/',
		}),
		'top.example.com',
	);
	assert.equal(
		mod.topHostOf({
			url: 'https://cdn.other.test/app.js',
			type: 'script',
			method: 'GET',
			initiator: 'https://init.example.com/',
		}),
		'init.example.com',
	);
	assert.equal(
		mod.topHostOf({
			url: 'https://cdn.other.test/app.js',
			type: 'script',
			method: 'GET',
		}),
		'',
	);
	assert.equal(mod.isMainFrame(mod.ELEMENT_MAIN_FRAME), true);
	assert.equal(mod.isMainFrame(mod.ELEMENT_SCRIPT), false);
});

test('ExtensionMatcher addOrUpdate replaces rulesets, moves them last, and remove drops them', () => {
	const ctx = {
		extensionBase: `chrome-extension://${'a'.repeat(32)}/`,
		session: false,
	};
	const r1 = mod.indexRule(
		{
			id: 1,
			priority: 1,
			action: { type: 'block' },
			condition: { urlFilter: '||blocked.example.com^' },
		},
		ctx,
	);
	const r2 = mod.indexRule(
		{
			id: 2,
			priority: 1,
			action: { type: 'allow' },
			condition: { urlFilter: '||allowed.example.com^' },
		},
		ctx,
	);
	assert.equal(r1.ok, true);
	assert.equal(r2.ok, true);

	const matcher = new mod.ExtensionMatcher('ext-1', 100);
	matcher.addOrUpdate([
		{ id: 'rs-a', priority: 1, rules: [r1.rule] },
		{ id: 'rs-b', priority: 2, rules: [r2.rule] },
	]);
	assert.deepEqual(
		matcher.list().map((rs) => rs.id),
		['rs-a', 'rs-b'],
	);
	assert.deepEqual(matcher.counts(), { beforeRequest: 2, headersReceived: 0 });
	const stats = matcher.indexStats();
	assert.equal(stats.length, 1);
	assert.equal(stats[0][0].rules, 2);

	// Updating rs-a replaces it and moves it to the end.
	matcher.addOrUpdate([{ id: 'rs-a', priority: 3, rules: [r1.rule] }]);
	assert.deepEqual(
		matcher.list().map((rs) => rs.id),
		['rs-b', 'rs-a'],
	);
	assert.equal(matcher.list()[1].priority, 3);

	matcher.remove(['rs-b']);
	assert.deepEqual(
		matcher.list().map((rs) => rs.id),
		['rs-a'],
	);
	assert.deepEqual(matcher.counts(), { beforeRequest: 1, headersReceived: 0 });
});
