import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const mc = await loadModule('src/mixedContent.ts');
const notices = await loadModule('src/mixedContentNotices.ts');

describe('src/mixedContent', () => {
	test('potentiallyTrustworthy classifies https, wss, loopback hosts, and plain http', () => {
		assert.equal(mc.potentiallyTrustworthy(new URL('https://a.example')), true);
		assert.equal(mc.potentiallyTrustworthy(new URL('wss://a.example')), true);
		assert.equal(mc.potentiallyTrustworthy(new URL('http://localhost/')), true);
		assert.equal(
			mc.potentiallyTrustworthy(new URL('http://sub.localhost/')),
			true,
		);
		assert.equal(mc.potentiallyTrustworthy(new URL('http://127.0.0.1/')), true);
		assert.equal(mc.potentiallyTrustworthy(new URL('http://[::1]/')), true);
		assert.equal(
			mc.potentiallyTrustworthy(new URL('http://a.example/')),
			false,
		);
	});

	test('mixedContentVerdict upgrades images, blocks scripts/imageSet, exempts IPs, and honors UIR', () => {
		const ctx = new URL('https://page.example/');
		const img = mc.mixedContentVerdict({
			url: new URL('http://cdn.example/pic.png'),
			destination: 'image',
			context: ctx,
			top: null,
			upgradeInsecure: false,
		});
		assert.equal(img.action, 'upgrade');
		assert.equal(img.url.href, 'https://cdn.example/pic.png');
		assert.equal(img.notices[0].kind, 'upgraded');

		const script = mc.mixedContentVerdict({
			url: new URL('http://cdn.example/a.js'),
			destination: 'script',
			context: ctx,
			top: null,
			upgradeInsecure: false,
		});
		assert.equal(script.action, 'block');
		assert.equal(script.notices[0].kind, 'blocked');

		const imageSet = mc.mixedContentVerdict({
			url: new URL('http://cdn.example/pic2.png'),
			destination: 'image',
			imageSet: true,
			context: ctx,
			top: null,
			upgradeInsecure: false,
		});
		assert.equal(imageSet.action, 'block');

		const ipImg = mc.mixedContentVerdict({
			url: new URL('http://198.51.100.10/pic.png'),
			destination: 'image',
			context: ctx,
			top: null,
			upgradeInsecure: false,
		});
		assert.equal(ipImg.action, 'allow');
		assert.deepEqual(
			ipImg.notices.map((n) => n.kind),
			['not-upgraded-ip', 'should-also'],
		);

		const uir = mc.mixedContentVerdict({
			url: new URL('http://cdn.example/a.js'),
			destination: 'script',
			context: new URL('http://page.example/'),
			top: null,
			upgradeInsecure: true,
		});
		assert.equal(uir.action, 'upgrade');
		assert.equal(uir.url.href, 'https://cdn.example/a.js');
		assert.equal(uir.notices.length, 0);
	});

	test('metaUpgradesInsecureRequests checks head only and ignores body meta tags', () => {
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
});

describe('src/mixedContentNotices', () => {
	test('noticeText formats blocked, upgraded, and websocket notices with Chrome levels', () => {
		const blocked = notices.noticeText(
			{
				kind: 'blocked',
				destination: 'script',
				url: 'http://cdn.example/a.js',
			},
			'https://page.example/',
		);
		assert.equal(blocked.level, 'error');
		assert.match(
			blocked.text,
			/insecure script 'http:\/\/cdn\.example\/a\.js'/,
		);

		const upgraded = notices.noticeText(
			{ kind: 'upgraded', url: 'http://cdn.example/pic.png' },
			'https://page.example/',
		);
		assert.equal(upgraded.level, 'warn');
		assert.match(upgraded.text, /automatically upgraded to HTTPS/);

		const ws = notices.noticeText(
			{ kind: 'websocket', url: 'ws://sock.example/' },
			'https://page.example/',
		);
		assert.equal(ws.level, 'error');
		assert.match(
			ws.text,
			/insecure WebSocket endpoint 'ws:\/\/sock\.example\/'/,
		);
	});
});
