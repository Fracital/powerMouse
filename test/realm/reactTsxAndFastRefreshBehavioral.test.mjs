import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadReact() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w394-beh-'));
	const out = path.join(dir, 'react.mjs');
	await build({
		entryPoints: ['src/realm/reactTsxRuntime.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const mod = await import(pathToFileURL(out).href);
	return {
		mod,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('transformReactTsx honors pragmas, directives, dev mode, and fastRefresh', async () => {
	const { mod, cleanup } = await loadReact();
	try {
		const classic = mod.transformReactTsx(
			'/** @jsx h */\n/** @jsxFrag Frag */\nexport const el = <><span>ok</span></>;',
			{ filename: 'classic.jsx' },
		);
		assert.equal(classic.runtime, 'classic');
		assert.equal(classic.pragma, 'h');
		assert.equal(classic.pragmaFrag, 'Frag');
		assert.ok(classic.code.includes('h(Frag, null'));
		assert.ok(classic.code.includes('h("span", null, "ok")'));

		const client = mod.transformReactTsx(
			'/* leading comment */\n"use client";\n/** @jsxImportSource preact */\nexport function Box() { return <div />; }',
			{ filename: 'Box.tsx' },
		);
		assert.equal(client.isClientModule, true);
		assert.equal(client.isServerModule, false);
		assert.deepEqual(client.directives, ['use client']);
		assert.equal(client.importSource, 'preact');
		assert.ok(client.code.includes('"preact/jsx-runtime"'));
		assert.equal(client.usedJsx, true);

		const server = mod.transformReactTsx(
			"'use server';\nexport function act(): string { return 'ok'; }",
			{ filename: 'actions.ts', development: true },
		);
		assert.equal(server.isServerModule, true);
		assert.equal(server.isClientModule, false);
		assert.equal(server.runtime, 'automatic-dev');
		assert.ok(!server.code.includes(': string'));

		const dev = mod.transformReactTsx('export const view = <><a>x</a></>;', {
			filename: 'dev.tsx',
			development: true,
			fastRefresh: true,
		});
		assert.equal(dev.runtime, 'automatic-dev');
		assert.equal(dev.usedJsxDev, true);
		assert.equal(dev.usedFragment, true);
		assert.ok(dev.code.includes('jsxDEV as _jsxDEV'));
		assert.ok(dev.code.includes('Fragment as _Fragment'));

		const fr = mod.transformReactTsx(
			'export function Counter() { const [n] = useState(0); return <button>{n}</button>; }',
			{ filename: 'Counter.tsx', fastRefresh: true, injectImports: false },
		);
		assert.deepEqual(fr.registeredComponents, ['Counter.tsx#Counter']);
		assert.ok(fr.hookSignatures['Counter.tsx#Counter'].includes('useState'));
		assert.ok(fr.code.includes('$RefreshReg$'));
		assert.ok(fr.code.includes('$RefreshSig$'));
		assert.ok(!fr.code.includes('import {'));
	} finally {
		await cleanup();
	}
});

test('createReactRewriter respects alwaysTransform, context type, and chaining', async () => {
	const { mod, cleanup } = await loadReact();
	try {
		const seen = [];
		const rw = mod.createReactRewriter({
			alwaysTransform: false,
			chainRewriter(code, ctx) {
				seen.push({ code, type: ctx.type, spec: ctx.specifier });
				return ctx.type === 'module'
					? { code: `${code}\n/*mod*/` }
					: `${code}\n/*scr*/`;
			},
		});

		const plain = rw('const x = 1 + 2;', {
			type: 'script',
			specifier: 'plain.js',
		});
		assert.equal(plain.code, 'const x = 1 + 2;\n/*scr*/');

		const scriptJsx = rw('const el = <div />;', {
			type: 'script',
			specifier: 'inline.js',
		});
		assert.ok(scriptJsx.code.includes('_jsx("div", {})'));
		assert.ok(!scriptJsx.code.includes('import {'));
		assert.ok(scriptJsx.code.endsWith('/*scr*/'));

		const modTsx = rw('export const el: unknown = <span />;', {
			type: 'module',
			specifier: 'view.tsx',
		});
		assert.ok(
			modTsx.code.includes('import { jsx as _jsx } from "react/jsx-runtime"'),
		);
		assert.ok(modTsx.code.endsWith('/*mod*/'));
		assert.equal(seen.length, 3);
	} finally {
		await cleanup();
	}
});

test('createFastRefreshRuntime tracks families, hook signatures, and refresh reports', async () => {
	const { mod, cleanup } = await loadReact();
	try {
		const rr = mod.createFastRefreshRuntime();
		const target = {};
		rr.injectIntoGlobalObject(target);
		assert.equal(typeof target.$RefreshReg$, 'function');
		assert.equal(typeof target.$RefreshSig$, 'function');

		rr.register('not-a-component', 'bad-id');
		assert.equal(rr.getFamilyByID('bad-id'), undefined);
		assert.equal(rr.performReactRefresh(), null);

		const reports = [];
		const unsub = rr.subscribe((r) => reports.push(r));

		function useCustomA() {}
		rr.setSignature(useCustomA, 'hookA-1');

		function CardV1() {}
		rr.setSignature(CardV1, 'card-v1', false, () => [useCustomA, undefined]);
		assert.equal(rr.compareSignatures(null, CardV1).reason, 'new-component');
		rr.register(CardV1, 'Card.tsx#Card');

		function CardV2() {}
		rr.setSignature(CardV2, 'card-v1', false, () => [useCustomA, undefined]);
		rr.register(CardV2, 'Card.tsx#Card');

		const r1 = rr.performReactRefresh();
		assert.ok(r1 !== null);
		assert.equal(r1.version, 1);
		assert.equal(r1.updatedFamilies.length, 1);
		assert.equal(r1.preservedFamilies.length, 1);
		assert.equal(r1.remountedFamilies.length, 0);
		assert.equal(rr.resolveFamilyType(CardV1), CardV2);
		assert.equal(rr.getFamilyByType(CardV2)?.version, 2);

		function CardV3() {}
		rr.setSignature(CardV3, 'card-v1', false, () => {
			throw new Error('hook lookup failed');
		});
		assert.equal(
			rr.compareSignatures(CardV2, CardV3).reason,
			'signature-changed',
		);
		rr.register(CardV3, 'Card.tsx#Card');

		const r2 = rr.performReactRefresh();
		assert.equal(r2.version, 2);
		assert.equal(r2.preservedFamilies.length, 0);
		assert.equal(r2.remountedFamilies.length, 1);
		assert.equal(r2.staleFamilies.length, 1);

		function CardV4() {}
		rr.setSignature(CardV4, 'card-v1', true);
		assert.equal(rr.compareSignatures(CardV3, CardV4).reason, 'force-reset');

		unsub();
		rr.register(CardV4, 'Card.tsx#Card');
		const r3 = rr.performReactRefresh();
		assert.equal(r3.version, 3);
		assert.equal(reports.length, 2);

		rr.reset();
		assert.equal(rr.getFamilyByID('Card.tsx#Card'), undefined);
		assert.equal(rr.performReactRefresh(), null);
	} finally {
		await cleanup();
	}
});
