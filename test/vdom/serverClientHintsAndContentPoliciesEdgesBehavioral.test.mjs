import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import esbuild from 'esbuild';

let instanceSeq = 0;

async function loadModule(relPath) {
	const seq = ++instanceSeq;
	const absEntry = path.resolve(relPath);
	const built = await esbuild.build({
		stdin: {
			contents: `// instance ${seq}\nexport * from ${JSON.stringify(absEntry)};\n`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = built.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${seq}`;
	return import(url);
}

test('server/clientHints covers parsePermissionsPolicy, parseAllowAttribute, parseDelegateCH, and metaHints edges', async () => {
	const mod = await loadModule('src/server/clientHints.ts');

	// parsePermissionsPolicy handles null/empty, *, self, inner lists, quoted origins, and ignores commas inside quotes/parens.
	assert.equal(mod.parsePermissionsPolicy(null).size, 0);
	assert.equal(mod.parsePermissionsPolicy('').size, 0);
	const pp = mod.parsePermissionsPolicy(
		'camera=*, geolocation=(self "https://a.example"), microphone=()',
	);
	assert.deepEqual(pp.get('camera'), { all: true, self: false, origins: [] });
	assert.deepEqual(pp.get('geolocation'), {
		all: false,
		self: true,
		origins: ['https://a.example'],
	});
	assert.deepEqual(pp.get('microphone'), {
		all: false,
		self: false,
		origins: [],
	});

	// parseAllowAttribute defaults to [src], handles 'self'/'none'/'src'/*/origins, and lowercases feature names.
	const allow = mod.parseAllowAttribute(
		"Camera; Microphone 'self' 'src' https://b.example; Fullscreen *; Payment 'none';",
		'https://frame.example',
	);
	assert.deepEqual(allow.get('camera'), {
		all: false,
		self: false,
		origins: ['https://frame.example'],
	});
	assert.deepEqual(allow.get('microphone'), {
		all: false,
		self: true,
		origins: ['https://frame.example', 'https://b.example'],
	});
	assert.deepEqual(allow.get('fullscreen'), {
		all: true,
		self: false,
		origins: [],
	});
	assert.deepEqual(allow.get('payment'), {
		all: false,
		self: false,
		origins: [],
	});

	// parseDelegateCH merges duplicate hint entries and drops invalid hint names and non-http(s) origins.
	const del = mod.parseDelegateCH(
		'Sec-CH-UA-Model https://a.example ftp://bad.example; sec-ch-ua-model https://b.example; invalid-hint https://c.example',
	);
	assert.deepEqual(del.get('sec-ch-ua-model'), [
		'https://a.example',
		'https://b.example',
	]);
	assert.equal(del.has('invalid-hint'), false);

	// metaHints ignores commented-out </head> and <meta> tags.
	const hints = mod.metaHints(
		'<html><head><!-- </head> <meta http-equiv="accept-ch" content="sec-ch-ua-platform"> -->' +
			'<meta http-equiv="accept-ch" content="Sec-CH-UA-Model, Sec-CH-Width">' +
			'<meta http-equiv="delegate-ch" content="sec-ch-ua-model https://cdn.example">' +
			'</head><body><meta http-equiv="accept-ch" content="sec-ch-dpr"></body></html>',
	);
	assert.deepEqual(hints.accept, ['sec-ch-ua-model', 'sec-ch-width']);
	assert.deepEqual(hints.delegate.get('sec-ch-ua-model'), [
		'https://cdn.example',
	]);

	// allowlistMatches edge checks.
	assert.equal(
		mod.allowlistMatches(
			{ all: true, self: false, origins: [] },
			'https://a.example',
			'https://b.example',
		),
		true,
	);
	assert.equal(
		mod.allowlistMatches(
			{ all: false, self: true, origins: [] },
			'https://a.example',
			'https://a.example',
		),
		true,
	);
	assert.equal(
		mod.allowlistMatches(
			{ all: false, self: true, origins: [] },
			'https://a.example',
			'https://b.example',
		),
		false,
	);
});

test('server/contentPolicies covers integrityPolicyDestinations, integrityRefuses, responsePolicies, workerPolicies, and directiveOf', async () => {
	const mod = await loadModule('src/server/contentPolicies.ts');

	// integrityPolicyDestinations parses only whole-token 'script'.
	assert.deepEqual(mod.integrityPolicyDestinations(null), []);
	assert.deepEqual(
		mod.integrityPolicyDestinations('blocked-destinations=()'),
		[],
	);
	assert.deepEqual(
		mod.integrityPolicyDestinations(
			'blocked-destinations=(noscript scripting)',
		),
		[],
	);
	assert.deepEqual(
		mod.integrityPolicyDestinations('blocked-destinations=(script image)'),
		['script'],
	);

	// responsePolicies & workerPolicies.
	const headers = new Headers({
		'content-security-policy':
			"default-src 'self'; script-src https://cdn.example",
		'content-security-policy-report-only': "img-src 'none'",
	});
	const policies = mod.responsePolicies(headers);
	assert.equal(policies.length, 2);
	const wp = mod.workerPolicies(headers, new URL('https://a.example/sw.js'));
	assert.ok(wp);
	assert.equal(wp.policies.length, 1);
	assert.equal(wp.policies[0][1], 'enforce');

	// rememberPolicies / knowsPoliciesOf / integrityRefuses.
	mod.rememberPolicies(
		'https://proxy.example/html/a',
		'cli-int',
		new URL('https://a.example/page'),
		[],
		mod.integrityPolicyDestinations('blocked-destinations=(script)'),
	);
	assert.equal(mod.knowsPoliciesOf('cli-int'), true);
	assert.equal(
		mod.integrityRefuses('cli-int', null, 'script', 'cors', false),
		true,
	);
	assert.equal(
		mod.integrityRefuses('cli-int', null, 'script', 'no-cors', true),
		true,
	);
	assert.equal(
		mod.integrityRefuses('cli-int', null, 'script', 'cors', true),
		false,
	);
	assert.equal(
		mod.integrityRefuses('cli-int', null, 'script', 'same-origin', true),
		false,
	);
	assert.equal(
		mod.integrityRefuses('cli-int', null, 'image', 'no-cors', false),
		false,
	);

	// directiveOf mappings.
	assert.equal(mod.directiveOf(''), 'connect-src');
	assert.equal(mod.directiveOf('empty'), 'connect-src');
	assert.equal(mod.directiveOf('json'), 'connect-src');
	assert.equal(mod.directiveOf('webidentity'), 'connect-src');
	assert.equal(mod.directiveOf('audio'), 'media-src');
	assert.equal(mod.directiveOf('video'), 'media-src');
	assert.equal(mod.directiveOf('track'), 'media-src');
	assert.equal(mod.directiveOf('font'), 'font-src');
	assert.equal(mod.directiveOf('image'), 'img-src');
});
