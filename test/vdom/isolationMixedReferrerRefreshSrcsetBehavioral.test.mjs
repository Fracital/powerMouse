import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import esbuild from 'esbuild';

const root = process.cwd();

async function load(entry) {
	const out = await esbuild.build({
		entryPoints: [path.join(root, entry)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = out.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('isolation evaluates COOP, COEP, DIP, Permissions-Policy, embedder refusals, and engine dispatch', async () => {
	const iso = await load('src/isolation.ts');
	const webkit = {
		credentialless: false,
		permission: false,
		dip: false,
		blank: false,
	};

	assert.equal(iso.embedderPolicy('require-corp'), 'require-corp');
	assert.equal(
		iso.embedderPolicy('require-corp; report-to="x"'),
		'require-corp',
	);
	assert.equal(iso.embedderPolicy('credentialless'), 'credentialless');
	assert.equal(iso.embedderPolicy('credentialless', webkit), 'unsafe-none');
	assert.equal(iso.embedderPolicy('"require-corp"'), 'unsafe-none');
	assert.equal(iso.embedderPolicy('Require-Corp'), 'unsafe-none');
	assert.equal(iso.embedderPolicy(null), 'unsafe-none');

	assert.equal(iso.openerSameOrigin('same-origin'), true);
	assert.equal(iso.openerSameOrigin('same-origin; report-to="a"'), true);
	assert.equal(iso.openerSameOrigin('same-origin-allow-popups'), false);
	assert.equal(iso.documentIsolates('isolate-and-require-corp'), true);
	assert.equal(iso.documentIsolates('isolate-and-credentialless'), true);
	assert.equal(iso.documentIsolates('isolate-and-require-corp', webkit), false);

	assert.equal(
		iso.policyAllowsSelf('cross-origin-isolated=()', null, 'https://a.test'),
		false,
	);
	assert.equal(
		iso.policyAllowsSelf(
			'cross-origin-isolated=(self "https://b.test")',
			null,
			'https://a.test',
		),
		true,
	);
	assert.equal(
		iso.policyAllowsSelf(
			'cross-origin-isolated=("https://b.test"), cross-origin-isolated=("https://a.test")',
			null,
			'https://a.test',
		),
		true,
	);
	assert.equal(
		iso.policyAllowsSelf(
			null,
			"cross-origin-isolated 'none'",
			'https://a.test',
		),
		false,
	);
	assert.equal(
		iso.policyAllowsSelf(
			null,
			'cross-origin-isolated https://a.test',
			'https://a.test',
		),
		true,
	);

	const hTop = new Headers({
		'cross-origin-opener-policy': 'same-origin',
		'cross-origin-embedder-policy': 'require-corp',
	});
	const topIso = iso.topLevelIsolation(
		iso.isolationHeaders(hTop),
		'https://a.test',
	);
	assert.deepEqual(topIso, {
		group: true,
		coep: 'require-corp',
		policy: true,
		isolated: true,
	});
	assert.equal(iso.isolationFacts(topIso), 'gcp');
	assert.equal(iso.isolationFacts(topIso, true), 'gcpd');

	const denied = iso.topLevelIsolation(
		iso.isolationHeaders(
			new Headers({
				'cross-origin-opener-policy': 'same-origin',
				'cross-origin-embedder-policy': 'credentialless',
				'permissions-policy': 'cross-origin-isolated=()',
			}),
		),
		'https://a.test',
	);
	assert.equal(denied.isolated, false);
	assert.equal(iso.isolationFacts(denied), 'gcn');
	assert.equal(
		iso.topLevelIsolation(
			iso.isolationHeaders(
				new Headers({
					'cross-origin-opener-policy': 'same-origin',
					'cross-origin-embedder-policy': 'require-corp',
					'permissions-policy': 'cross-origin-isolated=()',
				}),
			),
			'https://a.test',
			webkit,
		).isolated,
		true,
	);

	assert.deepEqual(
		iso.allowDelegates('cross-origin-isolated', 'https://b.test'),
		{
			delegates: 'none',
			origins: ['https://b.test'],
		},
	);
	assert.deepEqual(iso.allowDelegates('cross-origin-isolated *', null), {
		delegates: 'any',
		origins: [],
	});

	const embedder = {
		origin: 'https://a.test',
		coep: true,
		group: true,
		delegates: 'self',
		origins: ['https://b.test'],
		credentialless: false,
	};
	assert.equal(iso.delegatedTo(embedder, 'https://a.test'), true);
	assert.equal(iso.delegatedTo(embedder, 'https://b.test'), true);
	assert.equal(iso.delegatedTo(embedder, 'https://c.test'), false);
	assert.equal(
		iso.nestedIsolation(
			iso.isolationHeaders(
				new Headers({ 'cross-origin-embedder-policy': 'require-corp' }),
			),
			'https://b.test',
			embedder,
		).isolated,
		true,
	);

	assert.equal(
		iso.embedderRefuses(new Headers(), 'https://a.test', embedder, true),
		true,
	);
	assert.equal(
		iso.embedderRefuses(
			new Headers({ 'cross-origin-embedder-policy': 'require-corp' }),
			'https://c.test',
			embedder,
			false,
		),
		true,
	);
	assert.equal(
		iso.embedderRefuses(
			new Headers({
				'cross-origin-embedder-policy': 'require-corp',
				'cross-origin-resource-policy': 'same-site',
			}),
			'https://sub.a.test',
			embedder,
			true,
		),
		false,
	);

	const outHeaders = new Headers();
	iso.isolationResponseHeaders(outHeaders, {
		isolated: true,
		topLevel: true,
		severed: true,
	});
	assert.equal(
		outHeaders.get('cross-origin-embedder-policy'),
		iso.SERVED_EMBEDDER_POLICY,
	);
	assert.equal(
		outHeaders.get('document-isolation-policy'),
		'isolate-and-credentialless',
	);
	assert.equal(outHeaders.get('cross-origin-opener-policy'), null);

	assert.equal(
		iso.servedIsolationPolicy(
			iso.isolationHeaders(
				new Headers({ 'cross-origin-embedder-policy': 'require-corp' }),
			),
		),
		'isolate-and-require-corp',
	);
	assert.equal(
		iso.loadsPolicy(
			{ group: false, coep: 'unsafe-none', policy: true, isolated: true },
			iso.isolationHeaders(
				new Headers({
					'document-isolation-policy': 'isolate-and-credentialless',
				}),
			),
		),
		'credentialless',
	);
	assert.equal(
		iso.embedderPolicyBlocks('require-corp', new Headers(), false),
		true,
	);
	assert.equal(
		iso.embedderPolicyBlocks(
			'require-corp',
			new Headers({ 'cross-origin-resource-policy': 'cross-origin' }),
			false,
		),
		false,
	);
	assert.equal(
		iso.embedderPolicyBlocks('credentialless', new Headers(), false),
		false,
	);

	let asked = 0;
	const same = await iso.byEngine(
		async () => {
			asked++;
			return webkit;
		},
		(e) => (e.blank ? 1 : 1),
	);
	assert.equal(same, 1);
	assert.equal(asked, 0);
	const diff = await iso.byEngine(
		async () => {
			asked++;
			return webkit;
		},
		(e) => (e.credentialless ? 'yes' : 'no'),
	);
	assert.equal(diff, 'no');
	assert.equal(asked, 1);
});

test('mixedContent handles trustworthiness, upgrades, passive warnings, blocking, and CSP meta', async () => {
	const mc = await load('src/mixedContent.ts');

	assert.equal(mc.potentiallyTrustworthy(new URL('https://a.test/')), true);
	assert.equal(mc.potentiallyTrustworthy(new URL('wss://a.test/')), true);
	assert.equal(mc.potentiallyTrustworthy(new URL('http://localhost/')), true);
	assert.equal(
		mc.potentiallyTrustworthy(new URL('http://sub.localhost/')),
		true,
	);
	assert.equal(mc.potentiallyTrustworthy(new URL('http://127.0.0.2/')), true);
	assert.equal(mc.potentiallyTrustworthy(new URL('http://[::1]/')), true);
	assert.equal(mc.potentiallyTrustworthy(new URL('http://a.test/')), false);
	assert.equal(mc.insecure(new URL('http://a.test/')), true);
	assert.equal(mc.insecure(new URL('http://127.0.0.1/')), false);

	assert.equal(
		mc.upgradedURL(new URL('http://a.test:80/p')).href,
		'https://a.test/p',
	);
	assert.equal(
		mc.upgradedURL(new URL('http://a.test:8080/p')).href,
		'https://a.test:8080/p',
	);
	assert.equal(mc.upgradedURL(new URL('ws://a.test/s')).href, 'wss://a.test/s');

	assert.equal(
		mc.noticeNamesTop({ kind: 'blocked', url: 'http://a.test' }),
		true,
	);
	assert.equal(
		mc.noticeNamesTop({ kind: 'upgraded', url: 'http://a.test' }),
		false,
	);

	const imgUpgrade = mc.mixedContentVerdict({
		url: new URL('http://cdn.test/a.png'),
		destination: 'image',
		context: new URL('https://page.test/'),
		top: null,
		upgradeInsecure: false,
	});
	assert.equal(imgUpgrade.action, 'upgrade');
	assert.equal(imgUpgrade.url.href, 'https://cdn.test/a.png');
	assert.equal(imgUpgrade.notices[0].kind, 'upgraded');

	const ipImg = mc.mixedContentVerdict({
		url: new URL('http://203.0.113.10/a.png'),
		destination: 'image',
		context: new URL('https://page.test/'),
		top: null,
		upgradeInsecure: false,
	});
	assert.equal(ipImg.action, 'allow');
	assert.deepEqual(
		ipImg.notices.map((n) => n.kind),
		['not-upgraded-ip', 'should-also'],
	);

	const scriptBlock = mc.mixedContentVerdict({
		url: new URL('http://cdn.test/a.js'),
		destination: 'script',
		context: new URL('https://page.test/'),
		top: null,
		upgradeInsecure: false,
	});
	assert.equal(scriptBlock.action, 'block');
	assert.equal(scriptBlock.notices[0].destination, 'script');

	const uir = mc.mixedContentVerdict({
		url: new URL('http://cdn.test/a.js'),
		destination: 'script',
		context: new URL('http://page.test/'),
		top: null,
		upgradeInsecure: true,
	});
	assert.equal(uir.action, 'upgrade');
	assert.equal(uir.notices.length, 0);

	assert.equal(
		mc.upgradesInsecureRequests(
			"default-src 'self'; upgrade-insecure-requests",
		),
		true,
	);
	assert.equal(
		mc.metaUpgradesInsecureRequests(
			'<head><meta http-equiv="Content-Security-Policy" content="upgrade-insecure-requests"></head><body></body>',
		),
		true,
	);
	assert.equal(
		mc.metaUpgradesInsecureRequests(
			'<head></head><body><meta http-equiv="Content-Security-Policy" content="upgrade-insecure-requests"></body>',
		),
		false,
	);
});

test('referrerPolicy computes Referer across policies, downgrades, credentials, and non-http sources', async () => {
	const { DEFAULT_REFERRER_POLICY, refererFor } = await load(
		'src/referrerPolicy.ts',
	);
	assert.equal(DEFAULT_REFERRER_POLICY, 'strict-origin-when-cross-origin');

	const src = new URL('https://user:pass@a.test/path?q=1#frag');
	const same = new URL('https://a.test/other');
	const cross = new URL('https://b.test/other');
	const down = new URL('http://b.test/other');

	assert.equal(refererFor(new URL('about:blank'), cross, 'unsafe-url'), null);
	assert.equal(refererFor(src, same, 'no-referrer'), null);
	assert.equal(refererFor(src, down, 'unsafe-url'), 'https://a.test/path?q=1');
	assert.equal(refererFor(src, same, 'origin'), 'https://a.test/');
	assert.equal(refererFor(src, same, 'same-origin'), 'https://a.test/path?q=1');
	assert.equal(refererFor(src, cross, 'same-origin'), null);
	assert.equal(refererFor(src, cross, 'strict-origin'), 'https://a.test/');
	assert.equal(refererFor(src, down, 'strict-origin'), null);
	assert.equal(
		refererFor(src, cross, 'no-referrer-when-downgrade'),
		'https://a.test/path?q=1',
	);
	assert.equal(refererFor(src, down, 'no-referrer-when-downgrade'), null);
	assert.equal(
		refererFor(src, cross, 'origin-when-cross-origin'),
		'https://a.test/',
	);
	assert.equal(
		refererFor(src, same, 'strict-origin-when-cross-origin'),
		'https://a.test/path?q=1',
	);
	assert.equal(
		refererFor(src, cross, 'strict-origin-when-cross-origin'),
		'https://a.test/',
	);
	assert.equal(refererFor(src, down, 'strict-origin-when-cross-origin'), null);
});

test('refresh parses timings/URLs and routes http, https, and data targets while skipping javascript', async () => {
	const [{ parseRefresh, modifyRefresh }, { default: StompURL }, Codecs] =
		await Promise.all([
			load('src/refresh.ts'),
			load('src/StompURL.ts'),
			load('src/Codecs.ts'),
		]);

	assert.deepEqual(parseRefresh('5'), { time: '5', url: null });
	assert.deepEqual(parseRefresh('5.5; url="https://a.test/x"'), {
		time: '5.5',
		url: 'https://a.test/x',
	});
	assert.deepEqual(parseRefresh("0, URL='https://a.test/y'"), {
		time: '0',
		url: 'https://a.test/y',
	});
	assert.deepEqual(parseRefresh('3; https://a.test/z'), {
		time: '3',
		url: 'https://a.test/z',
	});

	const config = {
		directory: '/stomp/tab1/',
		scope: '/stomp/',
		codec: new Codecs.Base64Codec(''),
	};
	const base = new StompURL(
		'https://a.test/start',
		config.codec,
		config.directory,
	);
	assert.equal(
		modifyRefresh('5; url=javascript:alert(1)', base, config),
		'5; url=javascript:alert(1)',
	);
	const routed = modifyRefresh('2; url=/next', base, config);
	assert.ok(routed.startsWith('2; url=/stomp/tab1/'));
	assert.ok(routed.includes('/html/'));
	assert.equal(modifyRefresh('10', base, config), '10');
});

test('srcset parses embedded commas, trailing commas, descriptors, and stringifies cleanly', async () => {
	const { parseSrcset, stringifySrcset } = await load('src/srcset.ts');

	const parsed = parseSrcset(
		'https://cdn.test/w_300,c_fill/a.jpg 300w, https://cdn.test/b.jpg 2x, data:image/png;base64,abc, https://cdn.test/c.jpg 100h',
	);
	assert.deepEqual(parsed, [
		{ url: 'https://cdn.test/w_300,c_fill/a.jpg', width: 300 },
		{ url: 'https://cdn.test/b.jpg', density: 2 },
		{ url: 'data:image/png;base64,abc' },
		{ url: 'https://cdn.test/c.jpg', height: 100 },
	]);
	assert.equal(
		stringifySrcset(parsed),
		'https://cdn.test/w_300,c_fill/a.jpg 300w, https://cdn.test/b.jpg 2x, data:image/png;base64,abc, https://cdn.test/c.jpg 100h',
	);
});
