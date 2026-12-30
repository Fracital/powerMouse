import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadReact() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w382-beh-'));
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

test('transformReactTsx compiles JSX and TypeScript annotations', async () => {
	const { mod, cleanup } = await loadReact();
	try {
		const res = mod.transformReactTsx(
			'function App(props: { name: string }) { return <div className="x">hi {props.name}</div>; }',
			{ filename: 'App.tsx' },
		);
		assert.equal(typeof res.code, 'string');
		assert.ok(res.code.length > 0);
		assert.equal(res.code.includes(': { name: string }'), false);
	} finally {
		await cleanup();
	}
});

test('createReactRuntime creates elements and supports FastRefresh runtime', async () => {
	const { mod, cleanup } = await loadReact();
	try {
		const runtime = mod.createReactRuntime();
		const el = runtime.jsx('div', { id: 'root', children: 'hello' }, 'k1');
		assert.equal(el.$$typeof, mod.REACT_ELEMENT_TYPE);
		assert.equal(el.type, 'div');
		assert.equal(el.key, 'k1');
		assert.equal(el.props.id, 'root');
		assert.equal(el.props.children, 'hello');

		const frag = runtime.jsx(mod.REACT_FRAGMENT_TYPE, { children: [el] });
		assert.equal(frag.type, mod.REACT_FRAGMENT_TYPE);

		const rr = mod.createFastRefreshRuntime();
		assert.equal(typeof rr, 'object');
		assert.ok(rr !== null);
	} finally {
		await cleanup();
	}
});
