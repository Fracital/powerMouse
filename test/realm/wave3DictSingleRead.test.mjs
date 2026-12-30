import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadModule() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w3-single-read-'));
	const outfile = path.join(dir, 'mod.mjs');
	await build({
		entryPoints: ['src/realm/mdnWave3Platform.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile,
		logLevel: 'silent',
	});
	const mod = await import(pathToFileURL(outfile).href);
	return { mod, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

function makeCounter(values) {
	const counts = {};
	const obj = {};
	for (const [k, v] of Object.entries(values)) {
		counts[k] = 0;
		Object.defineProperty(obj, k, {
			enumerable: true,
			get() {
				counts[k] += 1;
				return v;
			},
		});
	}
	return { obj, counts };
}

test('mdnWave3Platform event/coord/notification constructors read dictionary members once', async () => {
	const { mod, cleanup } = await loadModule();
	try {
		const anim = makeCounter({
			animationName: 'fade',
			elapsedTime: 1.5,
			pseudoElement: '::before',
		});
		const ae = new mod.VirtualAnimationEvent('animationend', anim.obj);
		assert.equal(ae.animationName, 'fade');
		assert.deepEqual(anim.counts, {
			animationName: 1,
			elapsedTime: 1,
			pseudoElement: 1,
		});

		const trans = makeCounter({
			propertyName: 'opacity',
			elapsedTime: 0.25,
			pseudoElement: '::after',
		});
		const te = new mod.VirtualTransitionEvent('transitionend', trans.obj);
		assert.equal(te.propertyName, 'opacity');
		assert.deepEqual(trans.counts, {
			propertyName: 1,
			elapsedTime: 1,
			pseudoElement: 1,
		});

		const csp = makeCounter({
			documentURI: 'https://example.com/',
			referrer: '',
			blockedURI: 'https://evil.test/x.js',
			violatedDirective: 'script-src',
			effectiveDirective: 'script-src-elem',
			originalPolicy: "default-src 'self'",
			sourceFile: 'https://example.com/a.js',
			sample: 'alert(1)',
		});
		const ce = new mod.VirtualSecurityPolicyViolationEvent(
			'securitypolicyviolation',
			csp.obj,
		);
		assert.equal(ce.blockedURI, 'https://evil.test/x.js');
		for (const [k, c] of Object.entries(csp.counts)) {
			assert.equal(c, 1, `CSP ${k} read ${c} times`);
		}

		const geo = makeCounter({
			latitude: 37.7,
			longitude: -122.4,
			accuracy: 10,
			altitude: 15,
			altitudeAccuracy: 5,
			heading: 90,
			speed: 2,
		});
		const coords = new mod.VirtualGeolocationCoordinates(geo.obj);
		assert.equal(coords.altitude, 15);
		for (const [k, c] of Object.entries(geo.counts)) {
			assert.equal(c, 1, `Geo ${k} read ${c} times`);
		}

		const act = makeCounter({
			action: 'open',
			title: 'Open',
			icon: '/icon.png',
		});
		const notif = makeCounter({
			dir: 'ltr',
			lang: 'en',
			body: 'hi',
			navigate: 'https://example.com',
			tag: 't1',
			image: '/img.png',
			icon: '/i.png',
			badge: '/b.png',
			silent: false,
			timestamp: 1000,
			data: { a: 1 },
			actions: [act.obj],
		});
		const n = new mod.VirtualNotification('Hello', notif.obj);
		assert.equal(n.dir, 'ltr');
		assert.equal(n.actions[0].icon, '/icon.png');
		for (const [k, c] of Object.entries(notif.counts)) {
			assert.equal(c, 1, `Notification ${k} read ${c} times`);
		}
		assert.equal(act.counts.icon, 1);
	} finally {
		await cleanup();
	}
});
