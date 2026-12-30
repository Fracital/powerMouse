import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadBundle() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w395-beh-'));
	const out = path.join(dir, 'bundle.mjs');
	await build({
		stdin: {
			contents: `
				export * from './src/realm/reactTsxRuntime.ts';
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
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

test('createReactRuntime hooks, props mapping, context, and unmount cleanup', async () => {
	const { mod, cleanup } = await loadBundle();
	try {
		const rt = mod.createReactRuntime();
		assert.throws(() => rt.useState(0), /inside a component render/);
		assert.throws(() => rt.useEffect(() => {}), /inside a component render/);
		assert.throws(
			() => rt.useContext(rt.createContext(1)),
			/inside a component render/,
		);

		const ThemeCtx = rt.createContext('light');
		const effectLog = [];
		let incRef = null;
		let dispatchRef = null;
		let memoRuns = 0;

		function Child() {
			const theme = rt.useContext(ThemeCtx);
			const id = rt.useId();
			const [count, setCount] = rt.useState(() => 1);
			const [total, dispatch] = rt.useReducer((s, a) => s + a.delta, 10);
			const ref = rt.useRef('keep');
			const doubled = rt.useMemo(() => {
				memoRuns++;
				return count * 2;
			}, [count]);
			incRef = setCount;
			dispatchRef = dispatch;

			rt.useEffect(() => {
				effectLog.push(`run:${count}`);
				return () => effectLog.push(`clean:${count}`);
			}, [count]);

			return rt.createElement(
				'label',
				{
					className: 'box',
					htmlFor: id,
					style: { backgroundColor: 'red', fontSize: '12px' },
					disabled: false,
					hidden: true,
					'data-ref': ref.current,
					onClick: () => setCount((c) => c + 1),
				},
				`${theme}:${id}:${count}:${doubled}:${total}`,
			);
		}

		const doc = new mod.VirtualDocument();
		const host = doc.createElement('div');
		const root = rt.createRoot(host, doc);

		root.render(
			rt.createElement(ThemeCtx.Provider, { value: 'dark' }, rt.jsx(Child, {})),
		);
		assert.equal(ThemeCtx._currentValue, 'light');

		const label = host.childNodes[0];
		assert.equal(label.tagName.toLowerCase(), 'label');
		assert.equal(label.getAttribute('class'), 'box');
		assert.equal(label.getAttribute('for'), ':r0:');
		assert.equal(
			label.getAttribute('style'),
			'background-color: red; font-size: 12px',
		);
		assert.equal(label.getAttribute('disabled'), null);
		assert.equal(label.getAttribute('hidden'), '');
		assert.equal(label.getAttribute('data-ref'), 'keep');
		assert.equal(label.textContent, 'dark::r0::1:2:10');
		assert.deepEqual(effectLog, ['run:1']);
		assert.equal(memoRuns, 1);

		// Same value bailout does not rerender or re-run memo/effect.
		incRef(1);
		assert.equal(root.stats().renders, 1);
		assert.equal(memoRuns, 1);

		// Dispatch updates reducer without changing count deps (memo/effect skipped).
		dispatchRef({ delta: 5 });
		assert.equal(root.stats().renders, 2);
		assert.equal(memoRuns, 1);
		assert.equal(host.childNodes[0].textContent, 'dark::r0::1:2:15');
		assert.deepEqual(effectLog, ['run:1']);

		// State change cleans up old effect and re-runs memo + new effect.
		incRef((c) => c + 1);
		assert.equal(root.stats().renders, 3);
		assert.equal(memoRuns, 2);
		assert.equal(host.childNodes[0].textContent, 'dark::r0::2:4:15');
		assert.deepEqual(effectLog, ['run:1', 'clean:1', 'run:2']);

		root.unmount();
		assert.deepEqual(effectLog, ['run:1', 'clean:1', 'run:2', 'clean:2']);
		assert.equal(host.childNodes.length, 0);
	} finally {
		await cleanup();
	}
});

test('createReactRuntime Suspense, use(), lazy, and Fast Refresh state lifecycle', async () => {
	const { mod, cleanup } = await loadBundle();
	try {
		const refresh = mod.createFastRefreshRuntime();
		const rt = mod.createReactRuntime(refresh);
		const doc = new mod.VirtualDocument();
		const host = doc.createElement('div');
		const root = rt.createRoot(host, doc);

		let resolveData;
		const dataPromise = new Promise((r) => {
			resolveData = r;
		});

		function AsyncChild() {
			const data = rt.use(dataPromise);
			return rt.jsx('span', { children: data });
		}

		const LazyComp = rt.lazy(async () => ({
			default: () => rt.jsx('em', { children: 'lazy-ok' }),
		}));

		root.render(
			rt.jsx(rt.Fragment, {
				children: [
					rt.jsx(rt.Suspense, {
						fallback: rt.jsx('p', { children: 'loading-data' }),
						children: rt.jsx(AsyncChild, {}),
					}),
					rt.jsx(rt.Suspense, {
						fallback: rt.jsx('p', { children: 'loading-lazy' }),
						children: rt.jsx(LazyComp, {}),
					}),
				],
			}),
		);
		assert.equal(host.textContent, 'loading-dataloading-lazy');

		resolveData('loaded-data');
		await new Promise((r) => setTimeout(r, 10));
		assert.equal(host.textContent, 'loaded-datalazy-ok');

		// Fast Refresh preserved vs remounted state lifecycle.
		let setVal = null;
		function CounterV1() {
			const [n, setN] = rt.useState(0);
			setVal = setN;
			return rt.jsx('b', { children: `v1:${n}` });
		}
		refresh.setSignature(CounterV1, 'useState{n}');
		refresh.register(CounterV1, 'Counter.tsx#Counter');

		root.render(rt.jsx(CounterV1, {}));
		setVal(7);
		assert.equal(host.textContent, 'v1:7');

		function CounterV2() {
			const [n] = rt.useState(0);
			return rt.jsx('b', { children: `v2:${n}` });
		}
		refresh.setSignature(CounterV2, 'useState{n}');
		refresh.register(CounterV2, 'Counter.tsx#Counter');
		refresh.performReactRefresh();
		assert.equal(host.textContent, 'v2:7');
		assert.equal(root.stats().fastRefreshPreserved, 1);

		function CounterV3() {
			const [n] = rt.useState(99);
			return rt.jsx('b', { children: `v3:${n}` });
		}
		refresh.setSignature(CounterV3, 'useState{n}\nuseRef{r}');
		refresh.register(CounterV3, 'Counter.tsx#Counter');
		refresh.performReactRefresh();
		assert.equal(host.textContent, 'v3:99');
		assert.equal(root.stats().fastRefreshRemounted, 1);

		root.unmount();
	} finally {
		await cleanup();
	}
});
