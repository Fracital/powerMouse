import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export * from './src/mixedContent.ts';
				export * as coop from './src/coop.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('mixedContent handles trustworthiness, upgrades, notices, verdicts, and meta UIR', async () => {
	const mc = await loadModules();

	assert.equal(mc.potentiallyTrustworthy(new URL('https://a.test/')), true);
	assert.equal(mc.potentiallyTrustworthy(new URL('wss://a.test/')), true);
	assert.equal(mc.potentiallyTrustworthy(new URL('http://localhost/')), true);
	assert.equal(
		mc.potentiallyTrustworthy(new URL('http://sub.localhost/')),
		true,
	);
	assert.equal(mc.potentiallyTrustworthy(new URL('http://127.0.0.2/')), true);
	assert.equal(mc.potentiallyTrustworthy(new URL('http://[::1]/')), true);
	assert.equal(
		mc.potentiallyTrustworthy(new URL('http://example.com/')),
		false,
	);

	assert.equal(mc.insecure(new URL('http://example.com/')), true);
	assert.equal(mc.insecure(new URL('ws://example.com/')), true);
	assert.equal(mc.insecure(new URL('http://127.0.0.1/')), false);
	assert.equal(mc.restrictsMixedContent('https://top.test/'), true);
	assert.equal(mc.restrictsMixedContent('http://top.test/'), false);
	assert.equal(mc.restrictsMixedContent(null), false);

	assert.equal(
		mc.upgradedURL(new URL('http://example.com:80/a')).href,
		'https://example.com/a',
	);
	assert.equal(
		mc.upgradedURL(new URL('http://example.com:8080/a')).href,
		'https://example.com:8080/a',
	);
	assert.equal(
		mc.upgradedURL(new URL('ws://example.com/sock')).href,
		'wss://example.com/sock',
	);

	assert.equal(mc.noticeNamesTop({ kind: 'blocked', url: 'x' }), true);
	assert.equal(mc.noticeNamesTop({ kind: 'websocket', url: 'x' }), true);
	assert.equal(mc.noticeNamesTop({ kind: 'upgraded', url: 'x' }), false);

	// UIR upgrades active requests before mixed-content blocking.
	const uir = mc.mixedContentVerdict({
		url: new URL('http://cdn.test/app.js'),
		destination: 'script',
		context: new URL('http://site.test/'),
		top: null,
		upgradeInsecure: true,
	});
	assert.equal(uir.action, 'upgrade');
	assert.equal(uir.url.href, 'https://cdn.test/app.js');
	assert.equal(uir.notices.length, 0);

	// Passive video upgrades with media flag.
	const vid = mc.mixedContentVerdict({
		url: new URL('http://media.test/v.mp4'),
		destination: 'video',
		context: new URL('https://site.test/'),
		top: null,
		upgradeInsecure: false,
	});
	assert.equal(vid.action, 'upgrade');
	assert.equal(vid.media, true);
	assert.equal(vid.notices[0].kind, 'upgraded');

	// IP passive image is allowed with not-upgraded-ip and should-also notices.
	const ipImg = mc.mixedContentVerdict({
		url: new URL('http://93.184.216.34/a.png'),
		destination: 'image',
		context: new URL('https://site.test/'),
		top: null,
		upgradeInsecure: false,
	});
	assert.equal(ipImg.action, 'allow');
	assert.deepEqual(
		ipImg.notices.map((n) => n.kind),
		['not-upgraded-ip', 'should-also'],
	);

	// Loopback image is warned as not-upgraded-local without should-also.
	const localImg = mc.mixedContentVerdict({
		url: new URL('http://localhost/a.png'),
		destination: 'image',
		context: new URL('https://site.test/'),
		top: null,
		upgradeInsecure: false,
	});
	assert.equal(localImg.action, 'allow');
	assert.deepEqual(
		localImg.notices.map((n) => n.kind),
		['not-upgraded-local'],
	);

	// srcset/picture candidate (imageSet) is blocked, not upgraded.
	const imgSet = mc.mixedContentVerdict({
		url: new URL('http://cdn.test/a.png'),
		destination: 'image',
		imageSet: true,
		context: new URL('https://site.test/'),
		top: null,
		upgradeInsecure: false,
	});
	assert.equal(imgSet.action, 'block');
	assert.equal(imgSet.notices[0].kind, 'blocked');

	// metaUpgradesInsecureRequests scans only <head>.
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

test('coop openerPolicy, trustworthy, switchesGroup, and realPolicy follow spec', async () => {
	const { coop } = await loadModules();

	assert.equal(
		coop.openerPolicy('same-origin; report-to="g"', 'https://a.test'),
		'same-origin',
	);
	assert.equal(
		coop.openerPolicy('same-origin-allow-popups', 'http://localhost'),
		'same-origin-allow-popups',
	);
	assert.equal(
		coop.openerPolicy('noopener-allow-popups', 'http://127.0.0.1'),
		'noopener-allow-popups',
	);
	assert.equal(coop.openerPolicy('same-origin', 'http://a.test'), '');
	assert.equal(coop.openerPolicy('bogus-value', 'https://a.test'), '');
	assert.equal(coop.openerPolicy(null, 'https://a.test'), '');

	assert.equal(coop.trustworthy('https://a.test'), true);
	assert.equal(coop.trustworthy('http://sub.localhost'), true);
	assert.equal(coop.trustworthy('http://[::1]'), true);
	assert.equal(coop.trustworthy('ftp://a.test'), false);
	assert.equal(coop.trustworthy('http://example.com'), false);

	// Initial popup from allow-popups opener to unsafe-none keeps group.
	assert.equal(
		coop.switchesGroup(
			[true, 'same-origin-allow-popups', 'https://a.test', ''],
			'',
			'https://b.test',
		),
		false,
	);
	// noopener-allow-popups response always switches.
	assert.equal(
		coop.switchesGroup(
			[false, 'same-origin', 'https://a.test', 'same-origin'],
			'noopener-allow-popups',
			'https://a.test',
		),
		true,
	);
	// Matching same-origin policy keeps group.
	assert.equal(
		coop.switchesGroup(
			[false, 'same-origin', 'https://a.test', 'same-origin'],
			'same-origin',
			'https://a.test',
		),
		false,
	);
	// Different origin with same-origin policy switches.
	assert.equal(
		coop.switchesGroup(
			[false, 'same-origin', 'https://a.test', 'same-origin'],
			'same-origin',
			'https://b.test',
		),
		true,
	);

	assert.equal(coop.realPolicy('', false), '');
	assert.equal(coop.realPolicy('same-origin', false), 'same-origin');
	assert.equal(coop.realPolicy('', true), 'same-origin');
	assert.equal(coop.realPolicy('same-origin', true), '');
});
