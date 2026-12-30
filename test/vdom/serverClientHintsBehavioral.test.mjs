import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadClientHintsModule() {
	const outDir = join(
		tmpdir(),
		`stomp-client-hints-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'clientHints.mjs');
	await esbuild.build({
		entryPoints: ['src/server/clientHints.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		outfile: outFile,
	});
	return {
		mod: await import(pathToFileURL(outFile).href),
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('clientHints: allowlistMatches, parsePermissionsPolicy, parseAllowAttribute, parseDelegateCH, metaHints', async () => {
	const { mod, cleanup } = await loadClientHintsModule();
	try {
		assert.equal(
			mod.allowlistMatches(
				{ all: true, self: false, origins: [] },
				'https://other.example',
				'https://self.example',
			),
			true,
		);
		assert.equal(
			mod.allowlistMatches(
				{ all: false, self: true, origins: [] },
				'https://self.example',
				'https://self.example',
			),
			true,
		);
		assert.equal(
			mod.allowlistMatches(
				{ all: false, self: true, origins: [] },
				'https://other.example',
				'https://self.example',
			),
			false,
		);
		assert.equal(
			mod.allowlistMatches(
				{ all: false, self: false, origins: ['https://*.example.com'] },
				'https://sub.example.com',
				'https://self.example',
			),
			true,
		);
		assert.equal(
			mod.allowlistMatches(
				{ all: false, self: false, origins: ['https://*.example.com'] },
				'http://sub.example.com',
				'https://self.example',
			),
			false,
		);
		assert.equal(
			mod.allowlistMatches(
				{ all: false, self: false, origins: ['https://a.example'] },
				'https://a.example',
				'https://self.example',
			),
			true,
		);

		assert.equal(mod.parsePermissionsPolicy(null).size, 0);
		assert.equal(mod.parsePermissionsPolicy('').size, 0);
		const policy = mod.parsePermissionsPolicy(
			'camera=*, geolocation=self, microphone=(self "https://mic.example" "ftp://ignored.example" "https://*.sub.example"), ch-dpr=("https://a.example");report-to=main, broken, usb=()',
		);
		assert.deepEqual(policy.get('camera'), {
			all: true,
			self: false,
			origins: [],
		});
		assert.deepEqual(policy.get('geolocation'), {
			all: false,
			self: true,
			origins: [],
		});
		assert.deepEqual(policy.get('microphone'), {
			all: false,
			self: true,
			origins: ['https://mic.example', 'https://*.sub.example'],
		});
		assert.deepEqual(policy.get('ch-dpr'), {
			all: false,
			self: false,
			origins: ['https://a.example'],
		});
		assert.equal(policy.has('broken'), false);
		assert.deepEqual(policy.get('usb'), {
			all: false,
			self: false,
			origins: [],
		});

		const allow = mod.parseAllowAttribute(
			"camera; microphone 'self' 'src' https://ext.example 'none' ftp://bad.example; Geolocation *",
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
			origins: ['https://frame.example', 'https://ext.example'],
		});
		assert.deepEqual(allow.get('geolocation'), {
			all: true,
			self: false,
			origins: [],
		});

		const delegated = mod.parseDelegateCH(
			'Sec-CH-UA-Arch https://a.example invalid-url ftp://bad.example; not-a-hint https://a.example; sec-ch-dpr https://b.example/path',
		);
		assert.deepEqual(delegated.get('sec-ch-ua-arch'), ['https://a.example']);
		assert.deepEqual(delegated.get('sec-ch-dpr'), ['https://b.example']);
		assert.equal(delegated.has('not-a-hint'), false);

		const meta = mod.metaHints(
			'<meta http-equiv="Accept-CH" content="Sec-CH-DPR, sec-ch-dpr, Sec-CH-Width">' +
				'<meta http-equiv="delegate-ch" content="sec-ch-dpr https://a.example">' +
				"<meta http-equiv='delegate-ch' content='sec-ch-dpr https://b.example'>" +
				'<meta name="description" content="ignored">' +
				'<meta http-equiv="Accept-CH">',
		);
		assert.deepEqual(meta.accept, ['sec-ch-dpr', 'sec-ch-width']);
		assert.deepEqual(meta.delegate.get('sec-ch-dpr'), [
			'https://a.example',
			'https://b.example',
		]);
	} finally {
		cleanup();
	}
});

test('clientHints: document policy inheritance, syncXHRBlocked, browserPolicy, meta, reports, slot transfer, criticalRetry', async () => {
	const { mod, cleanup } = await loadClientHintsModule();
	try {
		const top = mod.recordDocument(
			'https://proxy.test/s/top#frag',
			'client-top',
			{
				origin: 'https://top.example',
				top: 'https://top.example',
				topLevel: true,
				enabled: new Set(['sec-ch-dpr']),
				permissionsPolicy: 'camera=(), sync-xhr=(), ch-dpr=(self)',
				parent: null,
			},
		);
		assert.equal(mod.hintsDocument('client-top'), top);
		assert.equal(mod.hintsDocument(undefined, 'https://proxy.test/s/top'), top);
		assert.equal(mod.topDocument('https://top.example'), top);
		assert.equal(mod.syncXHRBlocked(top), true);
		const topHeader = mod.browserPolicy(top);
		assert.ok(topHeader && topHeader.includes('camera=()'));
		assert.ok(!topHeader.includes('sync-xhr=()'));

		assert.equal(
			mod.policyAllows(top.policy, 'ch-dpr', 'https://top.example'),
			true,
		);
		assert.equal(
			mod.policyAllows(top.policy, 'ch-dpr', 'https://cdn.example'),
			false,
		);
		mod.applyMeta(
			top,
			'<meta http-equiv="Accept-CH" content="Sec-CH-Viewport-Width">' +
				'<meta http-equiv="delegate-ch" content="sec-ch-dpr https://cdn.example">',
		);
		assert.equal(top.enabled.has('sec-ch-viewport-width'), true);
		assert.equal(top.enabled.has('sec-ch-dpr'), true);
		assert.equal(
			mod.policyAllows(top.policy, 'ch-dpr', 'https://cdn.example'),
			true,
		);

		const child = mod.recordDocument(
			'https://proxy.test/s/frame',
			'client-frame',
			{
				origin: 'https://frame.example',
				top: 'https://top.example',
				topLevel: false,
				enabled: new Set(),
				permissionsPolicy: null,
				parent: top,
				allow: 'geolocation; ch-dpr',
			},
		);
		assert.equal(child.features.get('camera'), false);
		assert.equal(child.features.get('geolocation'), true);
		assert.equal(
			mod.policyAllows(child.policy, 'ch-dpr', 'https://frame.example'),
			true,
		);
		assert.equal(
			mod.policyAllows(child.policy, 'ch-dpr', 'https://other.example'),
			false,
		);
		// applyMeta is a no-op on non-top-level documents
		mod.applyMeta(
			child,
			'<meta http-equiv="Accept-CH" content="Sec-CH-UA-Arch">',
		);
		assert.equal(child.enabled.has('sec-ch-ua-arch'), false);

		const dir = '/stomp/dir1/';
		const initial = mod.getCurrentViewportAndDisplay(dir);
		assert.equal(initial.width, 1280);
		assert.equal(initial.height, 720);

		mod.recordReport(dir, undefined, {
			top: true,
			viewport: [1440.4, 900.2],
			dpr: 2,
			colorScheme: 'dark',
			reducedMotion: 'reduce',
			reducedTransparency: 'reduce',
		});
		assert.deepEqual(mod.getCurrentViewportAndDisplay(dir), {
			width: 1440,
			height: 900,
			dpr: 2,
			colorScheme: 'dark',
			reducedMotion: 'reduce',
			reducedTransparency: 'reduce',
		});

		// non-finite values are ignored
		mod.recordReport(dir, undefined, {
			top: true,
			viewport: [Number.NaN, -5],
			dpr: Number.POSITIVE_INFINITY,
		});
		assert.equal(mod.getCurrentViewportAndDisplay(dir).width, 1440);
		assert.equal(mod.getCurrentViewportAndDisplay(dir).dpr, 2);

		mod.recordReport(dir, 'client-top', {
			viewport: [800, 600],
			accept: ['sec-ch-ua-model', 'not-a-hint'],
		});
		assert.deepEqual(top.viewport, [800, 600]);
		assert.equal(top.enabled.has('sec-ch-ua-model'), true);
		assert.equal(top.enabled.has('not-a-hint'), false);
		assert.equal(mod.getCurrentViewportAndDisplay(dir).width, 800);

		const departed = await mod.departingHints(
			'https://proxy.test/s/top',
			'https://top.example',
			dir,
		);
		assert.equal(departed.parent, top);
		assert.equal(departed.top, top);
		assert.deepEqual(departed.viewport, [800, 600]);

		mod.arrivingHints(
			{
				parent: top,
				top,
				accepted: ['sec-ch-dpr'],
				viewport: [1024, 768],
			},
			'https://proxy.test/s/arrived#h',
			'/stomp/dir2/',
			true,
		);
		assert.equal(
			mod.hintsDocument(undefined, 'https://proxy.test/s/arrived'),
			top,
		);
		assert.equal(mod.getCurrentViewportAndDisplay('/stomp/dir2/').width, 1024);

		assert.equal(
			mod.criticalRetry(null, new Set(['sec-ch-dpr']), new Set()),
			false,
		);
		assert.equal(
			mod.criticalRetry('Sec-CH-DPR', new Set(['sec-ch-dpr']), new Set()),
			true,
		);
		assert.equal(
			mod.criticalRetry(
				'Sec-CH-DPR',
				new Set(['sec-ch-dpr']),
				new Set(['sec-ch-dpr']),
			),
			false,
		);
		assert.equal(
			mod.criticalRetry('Sec-CH-Width', new Set(['sec-ch-dpr']), new Set()),
			false,
		);
	} finally {
		cleanup();
	}
});
