import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadMatchHelpers() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					Params,
					actionGreater,
					isAllow,
					isThirdParty,
					maxAction,
					parseOrigin,
				} from './src/extensions/dnr/match.ts';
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

test('parseOrigin, isThirdParty, actionGreater, maxAction, and isAllow handle edge cases', async () => {
	const { actionGreater, isAllow, isThirdParty, maxAction, parseOrigin } =
		await loadMatchHelpers();

	assert.equal(parseOrigin(undefined), null);
	assert.equal(parseOrigin('null'), null);
	assert.equal(parseOrigin('data:text/html,hi'), null);
	assert.equal(parseOrigin('not-a-url'), null);
	assert.equal(
		parseOrigin('https://sub.example.com:8443/path'),
		'sub.example.com',
	);
	assert.equal(
		parseOrigin(`chrome-extension://${'a'.repeat(32)}/popup.html`),
		'a'.repeat(32),
	);

	assert.equal(isThirdParty('a.example.com', 'b.example.com'), false);
	assert.equal(isThirdParty('a.example.com', 'a.other.com'), true);
	assert.equal(isThirdParty('a.example.com', null), true);
	assert.equal(isThirdParty('', 'a.example.com'), true);

	const a1 = {
		type: 'block',
		priority: 2,
		rank: 1,
		ruleId: 10,
		extensionId: 'e1',
		rulesetId: 'r1',
	};
	const a2 = {
		type: 'allow',
		priority: 2,
		rank: 1,
		ruleId: 20,
		extensionId: 'e1',
		rulesetId: 'r1',
	};
	assert.equal(isAllow(a1), false);
	assert.equal(isAllow(a2), true);
	assert.equal(actionGreater(a2, a1), true);
	assert.equal(maxAction(null, a1), a1);
	assert.equal(maxAction(a1, null), a1);
	assert.equal(maxAction(a1, a2), a2);
});

test('Params computes lazy ngrams, hostSuffixes, and initiatorHostSuffixes', async () => {
	const { Params } = await loadMatchHelpers();
	const p = new Params({
		url: 'https://sub.example.com/path/file.js',
		initiator: 'https://cdn.other.test/',
		type: 'script',
		method: 'GET',
		tabId: 4,
		topHost: 'other.test',
	});
	assert.equal(p.host, 'sub.example.com');
	assert.equal(p.initiatorHost, 'cdn.other.test');
	assert.equal(p.thirdParty, true);
	assert.ok(p.ngramCount > 0);
	assert.equal(p.hostSuffixCount, 3);
	assert.equal(p.initiatorHostSuffixCount, 3);

	const opaque = new Params({
		url: 'https://example.com/',
		initiator: 'data:text/html,hi',
		type: 'main_frame',
		method: 'GET',
		topHost: 'example.com',
	});
	assert.equal(opaque.initiatorHost, null);
	assert.equal(opaque.initiatorHostSuffixCount, 0);
	assert.equal(opaque.thirdParty, true);
});
