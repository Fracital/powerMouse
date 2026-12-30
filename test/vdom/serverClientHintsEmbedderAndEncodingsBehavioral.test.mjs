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

const hintsMod = await loadTsModule('src/server/clientHints.ts');
const embedderMod = await loadTsModule('src/server/embedderPolicies.ts');
const encMod = await loadTsModule('src/server/documentEncodings.ts');

test('clientHints parses Permissions-Policy, allow attribute, delegate-ch, and meta hints', () => {
	assert.equal(
		hintsMod.allowlistMatches(
			{ all: false, self: false, origins: ['https://a.example'] },
			'https://a.example',
			'https://self.example',
		),
		true,
	);
	assert.equal(
		hintsMod.allowlistMatches(
			{ all: false, self: false, origins: ['https://a.example'] },
			'https://b.example',
			'https://self.example',
		),
		false,
	);
	assert.equal(
		hintsMod.allowlistMatches(
			{ all: false, self: true, origins: [] },
			'https://self.example',
			'https://self.example',
		),
		true,
	);
	assert.equal(
		hintsMod.allowlistMatches(
			{ all: true, self: false, origins: [] },
			'https://any.example',
			'https://self.example',
		),
		true,
	);

	const policy = hintsMod.parsePermissionsPolicy(
		'ch-ua-model=(self "https://cdn.example"), camera=()',
	);
	assert.ok(policy.has('ch-ua-model'));
	assert.equal(
		hintsMod.allowlistMatches(
			policy.get('ch-ua-model'),
			'https://app.example',
			'https://app.example',
		),
		true,
	);
	assert.equal(
		hintsMod.allowlistMatches(
			policy.get('ch-ua-model'),
			'https://cdn.example',
			'https://app.example',
		),
		true,
	);
	assert.equal(
		hintsMod.allowlistMatches(
			policy.get('camera'),
			'https://app.example',
			'https://app.example',
		),
		false,
	);

	const allow = hintsMod.parseAllowAttribute(
		"fullscreen 'self' https://video.example; microphone 'none'",
		'https://app.example',
		'https://frame.example',
	);
	assert.equal(
		hintsMod.allowlistMatches(
			allow.get('fullscreen'),
			'https://app.example',
			'https://app.example',
		),
		true,
	);
	assert.equal(
		hintsMod.allowlistMatches(
			allow.get('fullscreen'),
			'https://video.example',
			'https://app.example',
		),
		true,
	);
	assert.equal(
		hintsMod.allowlistMatches(
			allow.get('microphone'),
			'https://app.example',
			'https://app.example',
		),
		false,
	);

	const delegated = hintsMod.parseDelegateCH(
		'Sec-CH-UA-Model https://cdn.example; Sec-CH-UA-Platform',
	);
	assert.deepEqual(delegated.get('sec-ch-ua-model'), ['https://cdn.example']);
	assert.deepEqual(delegated.get('sec-ch-ua-platform'), []);

	const meta = hintsMod.metaHints(
		'<html><head><meta http-equiv="Accept-CH" content="Sec-CH-UA-Model"></head></html>',
	);
	assert.deepEqual(meta.accept, ['sec-ch-ua-model']);
});

test('embedderPolicies remembers and retrieves policies per routed URL and clientId', () => {
	const url = 'https://proxy.example/stomp/html/a';
	embedderMod.rememberEmbedderPolicy(url + '#frag', 'client-ep', {
		policy: 'require-corp',
	});
	assert.deepEqual(embedderMod.embedderPolicyOf('client-ep'), {
		policy: 'require-corp',
	});
	assert.deepEqual(embedderMod.embedderPolicyOf(undefined, url), {
		policy: 'require-corp',
	});
	assert.equal(
		embedderMod.embedderPolicyOf(
			undefined,
			'https://proxy.example/stomp/html/missing',
		),
		null,
	);
});

test('documentEncodings remembers charset per clientId and defaults to utf-8', () => {
	assert.equal(encMod.documentEncodingOf(undefined), 'utf-8');
	assert.equal(encMod.documentEncodingOf('unknown-client'), 'utf-8');
	encMod.rememberDocumentEncoding('client-1', 'windows-1252');
	assert.equal(encMod.documentEncodingOf('client-1'), 'windows-1252');
});
