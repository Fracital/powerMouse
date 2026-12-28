import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');

let tmpDir;
let vdomMod;
let workerMod;

before(async () => {
	tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dup-html-styles-'));
	const vdomOut = path.join(tmpDir, 'vdom.mjs');
	const workerOut = path.join(tmpDir, 'vdomWorker.mjs');
	await Promise.all([
		esbuild.build({
			entryPoints: [path.join(REPO_ROOT, 'src/vdom/index.ts')],
			bundle: true,
			format: 'esm',
			platform: 'node',
			target: 'es2022',
			outfile: vdomOut,
			logLevel: 'silent',
		}),
		esbuild.build({
			entryPoints: [path.join(REPO_ROOT, 'src/vdom/vdomWorker.ts')],
			bundle: true,
			format: 'esm',
			platform: 'node',
			target: 'es2022',
			outfile: workerOut,
			logLevel: 'silent',
		}),
	]);
	vdomMod = await import(pathToFileURL(vdomOut).href);
	workerMod = await import(pathToFileURL(workerOut).href);
	if (typeof vdomMod.preloadVdomCoreWasm === 'function') {
		await vdomMod.preloadVdomCoreWasm();
	}
});

after(async () => {
	if (tmpDir) {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

function collectActiveSheets(postedMessages) {
	const { MUTATION_OP, decodeMutationBatch } = vdomMod;
	const sheets = new Map();
	for (const msg of postedMessages) {
		if (!msg || msg.type !== 'STOMP_MUTATIONS') continue;
		const payload = msg.buffer ?? msg.payload ?? msg.bytes ?? msg.data;
		if (!payload) continue;
		const buf =
			payload instanceof Uint8Array
				? payload
				: payload instanceof ArrayBuffer
					? new Uint8Array(payload)
					: ArrayBuffer.isView(payload)
						? new Uint8Array(
								payload.buffer,
								payload.byteOffset,
								payload.byteLength,
							)
						: null;
		if (!buf) continue;
		const ops = decodeMutationBatch(buf);
		for (const op of ops) {
			if (op.op === MUTATION_OP.SET_SHEET) {
				if (op.cssText && op.cssText.trim().length > 0) {
					sheets.set(op.sheetId, op.cssText);
				} else {
					sheets.delete(op.sheetId);
				}
			}
		}
	}
	return sheets;
}

function runWorkerInit(html, url = 'https://www.airbnb.com/') {
	const posted = [];
	const runtime = new workerMod.VdomWorkerRuntime(
		(msg) => {
			posted.push(msg);
		},
		{ useWireProtocol: false },
	);
	runtime.handleMessage({
		type: 'INIT',
		tabId: 'dup-html-test',
		url,
		viewportWidth: 1280,
		viewportHeight: 800,
		html,
	});
	return { runtime, posted };
}

describe('Duplicate <html> start-tag merging (HTML5 §13.2.6.4.4 / §13.2.6.4.7)', () => {
	test('merges missing attributes from nested <html> onto existing root (JS parser)', () => {
		const html =
			'<!doctype html><html><html lang="en" dir="ltr" data-is-hyperloop="true">' +
			'<head><style id="linariaCssReset">*{box-sizing:border-box}</style>' +
			'<style id="linaria">.hero{color:red}</style></head>' +
			'<body><main>Airbnb</main></body></html>';
		const doc = vdomMod.parseHTMLDocument(html, 'https://www.airbnb.com/');

		assert.equal(doc.getElementsByTagName('html').length, 1);
		assert.equal(doc.documentElement.getAttribute('lang'), 'en');
		assert.equal(doc.documentElement.getAttribute('dir'), 'ltr');
		assert.equal(doc.documentElement.getAttribute('data-is-hyperloop'), 'true');
		assert.ok(doc.head, 'doc.head must exist');
		assert.ok(doc.body, 'doc.body must exist');
		assert.equal(doc.head.getElementsByTagName('style').length, 2);
		assert.equal(doc.getElementById('linaria')?.parentNode, doc.head);
		assert.equal(doc.body.textContent.trim(), 'Airbnb');
	});

	test('preserves existing attributes on first <html> and merges missing ones from later <html>', () => {
		const html =
			'<!doctype html><html lang="fr" data-first="1">' +
			'<html lang="en" dir="rtl"><head></head>' +
			'<body><html class="from-body" data-first="2"><p>ok</p></body></html>';
		const doc = vdomMod.parseHTMLDocument(html, 'https://example.com/');

		assert.equal(doc.getElementsByTagName('html').length, 1);
		assert.equal(doc.documentElement.getAttribute('lang'), 'fr');
		assert.equal(doc.documentElement.getAttribute('data-first'), '1');
		assert.equal(doc.documentElement.getAttribute('dir'), 'rtl');
		assert.equal(doc.documentElement.getAttribute('class'), 'from-body');
		assert.equal(doc.body.querySelector('p')?.textContent, 'ok');
	});

	test('does not leak attributes from <html> inside <template> onto outer <html>', () => {
		const html =
			'<!doctype html><html lang="en"><head></head><body>' +
			'<template><html lang="de" data-tpl="1"><html dir="rtl"></html></template>' +
			'</body></html>';
		const doc = vdomMod.parseHTMLDocument(html, 'https://example.com/');

		assert.equal(doc.documentElement.getAttribute('lang'), 'en');
		assert.equal(doc.documentElement.getAttribute('data-tpl'), null);
		assert.equal(doc.documentElement.getAttribute('dir'), null);
	});

	test('merges duplicate <html> attributes via WASM tokenizer path (>= 4096 chars)', () => {
		const padding = '<!-- ' + 'x'.repeat(4200) + ' -->';
		const html =
			'<!doctype html><html><html lang="en" dir="ltr" data-is-hyperloop="true">' +
			'<head><style id="linariaCssReset">*{box-sizing:border-box}</style>' +
			'<style id="linaria">.hero{color:rgb(255,56,92)}</style></head>' +
			`<body>${padding}<main>Airbnb WASM</main></body></html>`;
		assert.ok(html.length >= 4096);
		const doc = vdomMod.parseHTMLDocument(html, 'https://www.airbnb.com/');

		assert.equal(doc.getElementsByTagName('html').length, 1);
		assert.equal(doc.documentElement.getAttribute('lang'), 'en');
		assert.equal(doc.documentElement.getAttribute('dir'), 'ltr');
		assert.equal(doc.documentElement.getAttribute('data-is-hyperloop'), 'true');
		assert.equal(doc.head.getElementsByTagName('style').length, 2);
		assert.equal(doc.body.querySelector('main')?.textContent, 'Airbnb WASM');
	});
});

describe('vdomWorker inline <style> sheet survival during parseHTML', () => {
	test('retains all inline <style> sheets for Airbnb-style duplicate <html> markup', () => {
		const padding = '<!-- ' + 'p'.repeat(4200) + ' -->';
		const html =
			'<!doctype html><html><html lang="en" dir="ltr" data-is-hyperloop="true">' +
			'<head>' +
			'<style id="linariaCssReset">*{box-sizing:border-box}</style>' +
			'<style id="linaria">.hero{color:rgb(255,56,92)}</style>' +
			'</head>' +
			`<body>${padding}<div class="hero">Airbnb</div></body></html>`;

		const { runtime, posted } = runWorkerInit(html);
		try {
			const activeSheets = collectActiveSheets(posted);
			const allCss = [...activeSheets.values()].join('\n');
			assert.ok(
				allCss.includes('box-sizing'),
				`expected #linariaCssReset CSS in active sheets, got: ${allCss}`,
			);
			assert.ok(
				allCss.includes('rgb(255,56,92)') || allCss.includes('255, 56, 92'),
				`expected #linaria CSS in active sheets, got: ${allCss}`,
			);
		} finally {
			runtime.dispose();
		}
	});

	test('re-syncs descendant <style> sheets when parseHTMLDocumentInto reparents a subtree', () => {
		// No <head> or <body> tags: parseHTMLDocumentInto attaches <html> (syncing
		// the nested <style> inside #wrap), then creates <body> and moves #wrap
		// into <body> while isParsingHtml is still true.
		const html =
			'<!doctype html><html>' +
			'<div id="wrap"><style id="nested-style">.reparented{background:rgb(12,34,56)}</style><p>hi</p></div>' +
			'</html>';

		const { runtime, posted } = runWorkerInit(html, 'https://example.com/');
		try {
			const activeSheets = collectActiveSheets(posted);
			const allCss = [...activeSheets.values()].join('\n');
			assert.ok(
				allCss.includes('reparented'),
				`expected reparented <style> CSS to survive move into <body>, got: ${allCss}`,
			);
		} finally {
			runtime.dispose();
		}
	});
});
