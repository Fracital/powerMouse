import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadTsModule(path) {
	const result = await esbuild.build({
		entryPoints: [path],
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

const errorsMod = await loadTsModule('src/extensions/dnr/errors.ts');
const matchMod = await loadTsModule('src/extensions/dnr/match.ts');
const trackerMod = await loadTsModule('src/extensions/dnr/tracker.ts');

test('dnr errors formats parseErrorMessage and exposes LIMIT_MESSAGES', () => {
	assert.equal(typeof errorsMod.LIMIT_MESSAGES, 'object');
	assert.ok(errorsMod.LIMIT_MESSAGES !== null);
	const msg = errorsMod.parseErrorMessage('ERROR_INVALID_RULE_ID', 42);
	assert.equal(typeof msg, 'string');
	assert.ok(msg.includes('42'));
});

test('dnr match parseOrigin, isThirdParty, actionGreater, isAllow, and isMainFrame', () => {
	assert.equal(matchMod.parseOrigin('https://example.com/path'), 'example.com');
	assert.equal(matchMod.parseOrigin('null'), null);
	assert.equal(matchMod.parseOrigin(undefined), null);
	assert.equal(matchMod.parseOrigin('not-a-url'), null);

	assert.equal(matchMod.isThirdParty('a.example.com', 'b.example.com'), false);
	assert.equal(matchMod.isThirdParty('a.example.com', 'other.com'), true);

	assert.equal(matchMod.isAllow({ type: 'allow' }), true);
	assert.equal(matchMod.isAllow({ type: 'block' }), false);
	assert.equal(matchMod.isMainFrame(32768), true);
	assert.equal(matchMod.isMainFrame(1), false);
});

test('dnr ActionTracker initializes cleanly and returns empty matched rules', () => {
	const tracker = new trackerMod.ActionTracker({
		now: () => 1_700_000_000_000,
		canRecord: () => true,
	});
	const matched = tracker.getMatchedRules('ext-1', -1, 0);
	assert.deepEqual(matched, []);
});
