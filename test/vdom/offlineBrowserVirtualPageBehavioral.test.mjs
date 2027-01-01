import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tmpDir;
let mod;

before(async () => {
	tmpDir = mkdtempSync(join(tmpdir(), 'stomp-offline-browser-'));
	const out = join(tmpDir, 'bundle.mjs');
	await esbuild.build({
		entryPoints: ['src/vdom/OfflineBrowser.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'node20',
		outfile: out,
	});
	mod = await import(pathToFileURL(out).href);
});

after(() => {
	if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

function textResponse(body, status = 200) {
	return {
		ok: status >= 200 && status < 300,
		status,
		async text() {
			return body;
		},
	};
}

describe('OfflineBrowser createVirtualPage', () => {
	it('requires html or fetch transport and surfaces non-ok HTTP status', async () => {
		await assert.rejects(
			() => mod.createVirtualPage('https://example.test/missing'),
			/requires either options\.html or a fetch transport/,
		);
		await assert.rejects(
			() =>
				mod.createVirtualPage('https://example.test/404', {
					fetch: async () => textResponse('not found', 404),
				}),
			/HTTP 404/,
		);
	});

	it('loads HTML via fetch, queries DOM, and enforces cross-document guards', async () => {
		let seenSignal = null;
		const page = await mod.createVirtualPage('https://example.test/app', {
			instanceId: 'ob-test-1',
			fetch: async (url, init) => {
				seenSignal = init?.signal ?? null;
				if (url === 'https://example.test/app') {
					return textResponse(
						'<!doctype html><html><head><style>.hero { color: red; }</style></head>' +
							'<body><main id="root"><h1 class="hero">Hello</h1></main></body></html>',
					);
				}
				return textResponse('', 404);
			},
		});
		const other = await mod.createVirtualPage('https://other.test/', {
			instanceId: 'ob-test-2',
			html: '<p id="x">Other</p>',
		});
		try {
			assert.equal(page.url, 'https://example.test/app');
			assert.equal(page.origin, 'https://example.test');
			assert.equal(page.instanceId, 'ob-test-1');
			assert.equal(page.isDisposed, false);
			assert.equal(seenSignal?.aborted, false);

			const h1 = page.querySelector('.hero');
			assert.equal(h1?.textContent, 'Hello');
			assert.equal(page.querySelectorAll('h1').length, 1);
			assert.equal(page.getElementById('root')?.localName, 'main');
			assert.equal(page.getElementsByClassName('hero').length, 1);
			assert.equal(page.getElementsByTagName('h1').length, 1);
			assert.equal(page.getComputedStyle(h1).getPropertyValue('color'), 'red');
			assert.ok(page.getMatchedRules(h1).length >= 1);
			assert.ok(page.serialize().includes('<h1 class="hero">Hello</h1>'));

			const otherP = other.getElementById('x');
			assert.throws(
				() => page.getComputedStyle(otherP),
				/Cross-document style lookup denied/,
			);
			assert.throws(
				() => page.getMatchedRules(otherP),
				/Cross-document style lookup denied/,
			);
			assert.throws(
				() => page.dispatchEvent(otherP, { type: 'click' }),
				/Cross-document event dispatch denied/,
			);

			page.dispose();
			assert.equal(page.isDisposed, true);
			assert.equal(seenSignal?.aborted, true);
			// Second dispose is a safe no-op.
			page.dispose();
			assert.throws(() => page.querySelector('h1'), /has been disposed/);
		} finally {
			page.dispose();
			other.dispose();
		}
	});

	it('orders @import sheets before importers, deduplicates cycles, and caps depth', async () => {
		const fetched = [];
		const sheets = new Map([
			[
				'https://example.test/a.css',
				'@import "./b.css"; .target { color: rgb(1, 2, 3); }',
			],
			[
				'https://example.test/b.css',
				'@import "./a.css"; .target { color: rgb(9, 9, 9); }',
			],
		]);
		for (let i = 0; i <= 10; i++) {
			sheets.set(
				`https://example.test/d${i}.css`,
				`@import "./d${i + 1}.css"; .depth-${i} { opacity: 0.5; }`,
			);
		}

		const page = await mod.createVirtualPage(
			'https://example.test/index.html',
			{
				html:
					'<html><head>' +
					'<link rel="stylesheet" href="./a.css">' +
					'<link rel="stylesheet" href="./d0.css">' +
					'<style>.inline-only { display: flex; }</style>' +
					'</head><body><div id="t" class="target inline-only depth-8 depth-9"></div></body></html>',
				fetch: async (url) => {
					fetched.push(url);
					const body = sheets.get(url);
					return body === undefined
						? textResponse('missing', 404)
						: textResponse(body);
				},
			},
		);
		try {
			const el = page.getElementById('t');
			const cs = page.getComputedStyle(el);
			// b.css is imported before a.css completes, so a.css wins on equal specificity.
			assert.equal(cs.getPropertyValue('color'), 'rgb(1, 2, 3)');
			assert.equal(cs.getPropertyValue('display'), 'flex');
			assert.equal(cs.getPropertyValue('opacity'), '0.5');
			// Cycle deduplication ensures a.css and b.css are each fetched once.
			assert.equal(
				fetched.filter((u) => u === 'https://example.test/a.css').length,
				1,
			);
			assert.equal(
				fetched.filter((u) => u === 'https://example.test/b.css').length,
				1,
			);
			// Depth cap (> 8) stops recursion before d10.css.
			assert.ok(fetched.includes('https://example.test/d8.css'));
			assert.ok(!fetched.includes('https://example.test/d10.css'));
		} finally {
			page.dispose();
		}
	});

	it('skips initial stylesheets when loadStylesheets is false and accepts addStyleSheet', async () => {
		const page = await mod.createVirtualPage('https://example.test/manual', {
			loadStylesheets: false,
			html: '<html><head><style>.x { color: green; }</style></head><body><div class="x"></div></body></html>',
		});
		try {
			const el = page.querySelector('.x');
			assert.notEqual(
				page.getComputedStyle(el).getPropertyValue('color'),
				'green',
			);
			const sheetId = page.addStyleSheet('.x { color: purple; }');
			assert.ok(typeof sheetId === 'number' && sheetId > 0);
			assert.equal(
				page.getComputedStyle(el).getPropertyValue('color'),
				'purple',
			);
		} finally {
			page.dispose();
		}
	});
});
