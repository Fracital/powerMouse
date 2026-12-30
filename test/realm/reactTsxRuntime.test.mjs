import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tempDir;
let rtMod;
let realmMod;
let vdomMod;
let kernelMod;

before(async () => {
	tempDir = mkdtempSync(join(tmpdir(), 'stomp-react-tsx-test-'));

	const bundles = [
		{
			entry: resolve('src/realm/reactTsxRuntime.ts'),
			out: join(tempDir, 'reactTsxRuntime.mjs'),
		},
		{
			entry: resolve('src/realm/index.ts'),
			out: join(tempDir, 'realm.mjs'),
		},
		{
			entry: resolve('src/vdom/index.ts'),
			out: join(tempDir, 'vdom.mjs'),
		},
		{
			entry: resolve('src/kernel/index.ts'),
			out: join(tempDir, 'kernel.mjs'),
		},
	];

	await Promise.all(
		bundles.map((b) =>
			esbuild.build({
				entryPoints: [b.entry],
				outfile: b.out,
				bundle: true,
				format: 'esm',
				platform: 'neutral',
				mainFields: ['module', 'main'],
				target: 'es2022',
			}),
		),
	);

	rtMod = await import(pathToFileURL(bundles[0].out).href);
	realmMod = await import(pathToFileURL(bundles[1].out).href);
	vdomMod = await import(pathToFileURL(bundles[2].out).href);
	kernelMod = await import(pathToFileURL(bundles[3].out).href);
});

after(() => {
	if (tempDir) {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

describe('transformReactTsx: JSX runtimes, pragmas, and directives', () => {
	test('zero side effects on import', () => {
		assert.equal(typeof rtMod.transformReactTsx, 'function');
		assert.equal(typeof rtMod.createFastRefreshRuntime, 'function');
		assert.equal(typeof rtMod.createReactRewriter, 'function');
		assert.equal(typeof rtMod.createReactRuntime, 'function');
		assert.equal('$RefreshReg$' in globalThis, false);
		assert.equal('$RefreshSig$' in globalThis, false);
	});

	test('automatic JSX runtime emits _jsx, _jsxs, _Fragment, static key extraction, and imports', () => {
		const src = `
			const view = (
				<>
					<h1 key="title" className="hero">Hello &amp; Welcome</h1>
					<p>Line one</p>
				</>
			);
		`;
		const res = rtMod.transformReactTsx(src);
		assert.equal(res.runtime, 'automatic');
		assert.equal(res.usedJsx, true);
		assert.equal(res.usedJsxs, true);
		assert.equal(res.usedFragment, true);
		assert.match(
			res.code,
			/^import \{ jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment \} from "react\/jsx-runtime";/,
		);
		assert.match(
			res.code,
			/_jsx\("h1", \{ className: "hero", children: "Hello & Welcome" \}, "title"\)/,
		);
		assert.match(res.code, /_jsxs\(_Fragment, \{ children: \[/);
	});

	test('automatic-dev JSX runtime emits _jsxDEV with source location metadata', () => {
		const src = `const el = <div id="box"><span>hi</span></div>;`;
		const res = rtMod.transformReactTsx(src, {
			runtime: 'automatic-dev',
			filename: 'Card.tsx',
		});
		assert.equal(res.runtime, 'automatic-dev');
		assert.equal(res.usedJsxDev, true);
		assert.match(
			res.code,
			/^import \{ jsxDEV as _jsxDEV \} from "react\/jsx-dev-runtime";/,
		);
		assert.match(res.code, /_jsxDEV\("div",/);
		assert.match(res.code, /fileName: "Card\.tsx"/);
		assert.match(res.code, /lineNumber: 1/);
	});

	test('classic JSX runtime and @jsx / @jsxFrag pragmas', () => {
		const src = `
			/** @jsx h */
			/** @jsxFrag Frag */
			const node = <><span disabled>ok</span></>;
		`;
		const res = rtMod.transformReactTsx(src);
		assert.equal(res.runtime, 'classic');
		assert.equal(res.pragma, 'h');
		assert.equal(res.pragmaFrag, 'Frag');
		assert.equal(res.code.includes('import {'), false);
		assert.match(
			res.code,
			/h\(Frag, null, h\("span", \{ disabled: true \}, "ok"\)\)/,
		);
	});

	test('detects and preserves "use client" and "use server" directives before injected imports', () => {
		const clientSrc = `'use client';\nexport const Btn = () => <button>Go</button>;`;
		const clientRes = rtMod.transformReactTsx(clientSrc);
		assert.deepEqual(clientRes.directives, ['use client']);
		assert.equal(clientRes.isClientModule, true);
		assert.equal(clientRes.isServerModule, false);
		assert.ok(
			clientRes.code.indexOf("'use client'") <
				clientRes.code.indexOf('import { jsx as _jsx }'),
		);

		const serverSrc = `"use server";\nexport async function save(x: string): Promise<string> { return x; }`;
		const serverRes = rtMod.transformReactTsx(serverSrc);
		assert.deepEqual(serverRes.directives, ['use server']);
		assert.equal(serverRes.isClientModule, false);
		assert.equal(serverRes.isServerModule, true);
	});
});

describe('transformReactTsx: exotic TSX/JSX and TypeScript stripping', () => {
	test('disambiguates generic arrow functions from JSX elements and fragments', () => {
		const src = `
			const id = <T,>(x: T): T => x;
			const pair = <T, U>(a: T, b: U): [T, U] => [a, b];
			const getId = <T extends { id: number }>(item: T): number => item.id;
			const asyncId = async <T,>(x: T): Promise<T> => x;
			const frag = <><span>{id("ok")}</span></>;
		`;
		const res = rtMod.transformReactTsx(src, { injectImports: false });
		const fn = new Function(
			'_jsx',
			'_Fragment',
			`${res.code}\nreturn { id, pair, getId, asyncId, frag };`,
		);
		const rt = rtMod.createReactRuntime();
		const out = fn(rt.jsx, rt.Fragment);
		assert.equal(out.id(42), 42);
		assert.deepEqual(out.pair('a', 1), ['a', 1]);
		assert.equal(out.getId({ id: 99, name: 'x' }), 99);
		assert.equal(out.frag.type, rt.Fragment);
		assert.equal(out.frag.props.children.type, 'span');
		assert.equal(out.frag.props.children.props.children, 'ok');
	});

	test('transforms generic components, spread props, boolean shorthand, SVG, and MathML', () => {
		const src = `
			interface Item { id: number; label: string }
			function List<T extends Item>({ items, ...rest }: { items: T[]; className?: string }) {
				return (
					<ul {...rest} data-count={items.length}>
						{items.map((it: T) => <li key={it.id}>{it.label}</li>)}
					</ul>
				);
			}
			const baseProps = { className: 'menu', role: 'list' };
			const tree = (
				<section>
					{/* JSX comment should be stripped */}
					<List<Item> items={[{ id: 1, label: 'A' }]} {...baseProps} />
					<input disabled readOnly />
					<svg viewBox="0 0 10 10">
						<path stroke-width="2" xlink:href="#p" />
					</svg>
					<math>
						<mrow><mi>x</mi><mo>+</mo><mn>1</mn></mrow>
					</math>
				</section>
			);
		`;
		const res = rtMod.transformReactTsx(src, { injectImports: false });
		const rt = rtMod.createReactRuntime();
		const out = new Function(
			'_jsx',
			'_jsxs',
			'_Fragment',
			`${res.code}\nreturn { List, tree };`,
		)(rt.jsx, rt.jsxs, rt.Fragment);

		assert.equal(out.tree.type, 'section');
		assert.equal(out.tree.props.children.length, 4);
		const [listEl, inputEl, svgEl, mathEl] = out.tree.props.children;
		assert.equal(listEl.type, out.List);
		assert.equal(listEl.props.className, 'menu');
		assert.equal(listEl.props.role, 'list');
		assert.equal(inputEl.props.disabled, true);
		assert.equal(inputEl.props.readOnly, true);
		assert.equal(svgEl.type, 'svg');
		assert.equal(svgEl.props.children.props['stroke-width'], '2');
		assert.equal(svgEl.props.children.props['xlink:href'], '#p');
		assert.equal(mathEl.type, 'math');
	});

	test('strips interface, type, import/export type, as, satisfies, non-null !, and lowers enum / const enum', () => {
		const src = `
			import type { Foo } from './types';
			import { type Bar, helper } from './util';
			export type { Foo };
			export { type Bar, helper };

			interface Config {
				readonly name: string;
				retries?: number;
			}
			type Mode = 'fast' | 'safe';

			enum Status {
				Idle,
				Running = 10,
				Done = 'DONE',
			}
			const enum Flag {
				None = 0,
				Read = 1,
				Write = 2,
			}

			const cfg = { name: 'stomp', retries: 3 } satisfies Config;
			const mode = 'fast' as Mode;
			const maybe: { value?: number } = { value: 7 };
			const val: number = maybe.value!;
			const notEqual = val !== 0 && !false;

			class Box<T> {
				constructor(public readonly label: string, private item: T) {}
				get(): T {
					return this.item;
				}
			}
		`;
		const res = rtMod.transformReactTsx(src, { injectImports: false });
		assert.equal(res.code.includes('import type'), false);
		assert.equal(res.code.includes('export type'), false);
		assert.equal(res.code.includes('interface Config'), false);
		assert.equal(res.code.includes('satisfies'), false);
		assert.match(res.code, /import \{ helper \} from '\.\/util';/);
		assert.match(res.code, /export \{ helper \};/);

		// Strip import/export lines for Function evaluation of runtime semantics.
		const runnable = res.code
			.replace(/^\s*import\s+.*$/gm, '')
			.replace(/^\s*export\s+\{.*$/gm, '');
		const out = new Function(
			`${runnable}\nreturn { Status, Flag, cfg, mode, val, notEqual, box: new Box('k', 99) };`,
		)();

		assert.equal(out.Status.Idle, 0);
		assert.equal(out.Status[0], 'Idle');
		assert.equal(out.Status.Running, 10);
		assert.equal(out.Status[10], 'Running');
		assert.equal(out.Status.Done, 'DONE');
		assert.equal(out.Flag.Read, 1);
		assert.equal(out.Flag.Write, 2);
		assert.equal(out.cfg.name, 'stomp');
		assert.equal(out.mode, 'fast');
		assert.equal(out.val, 7);
		assert.equal(out.notEqual, true);
		assert.equal(out.box.label, 'k');
		assert.equal(out.box.get(), 99);
	});
});

describe('StompRealm + StompVM + BytecodeEngine (Tier 1 & Tier 2 JIT) + VirtualDOM', () => {
	test('createReactRewriter executes TSX natively inside StompRealm ShadowRealm boundary', () => {
		const realm = new realmMod.StompRealm({
			rewriter: rtMod.createReactRewriter({ injectImports: false }),
		});
		try {
			// Install minimal JSX factory inside the isolated realm.
			realm.evaluate(`
				globalThis._Fragment = 'fragment';
				globalThis._jsx = function(type, props) {
					if (typeof type === 'function') return type(props || {});
					var ch = props && props.children !== undefined ? props.children : '';
					var text = Array.isArray(ch) ? ch.join('') : String(ch);
					return '<' + type + '>' + text + '</' + type + '>';
				};
				globalThis._jsxs = globalThis._jsx;
			`);

			const renderGreeting = realm.evaluate(`
				interface Props { name: string }
				function Greeting({ name }: Props): string {
					return <section><h1>Hi {name}!</h1></section>;
				}
				(name: string): string => <Greeting name={name} />;
			`);

			assert.equal(typeof renderGreeting, 'function');
			assert.equal(
				renderGreeting('vida'),
				'<section><h1>Hi vida!</h1></section>',
			);
		} finally {
			realm.dispose();
		}
	});

	test('executes TSX through StompVM.Script in BytecodeEngine Tier 1 and promotes to Tier 2 JIT', () => {
		const tsxSource = `
			function Badge(props: { label: string; count: number }) {
				return <span className="badge">{props.label}:{props.count}</span>;
			}
			var rendered = null;
			for (var i = 0; i < 20; i++) {
				rendered = <Badge label="hits" count={i + 1} />;
			}
			rendered;
		`;
		const rewriter = rtMod.createReactRewriter({ injectImports: false });
		const rt = rtMod.createReactRuntime();

		// Tier 1 bytecode-only mode
		const bcScript = new realmMod.Script(tsxSource, {
			filename: 'Badge.tsx',
			rewriter,
			executionMode: 'bytecode',
		});
		const ctx1 = realmMod.createContext(rt.getRealmGlobals());
		const bcEl = bcScript.runInContext(ctx1);
		assert.equal(bcScript.stats().tier, 'bytecode');
		assert.equal(bcEl.props.label, 'hits');
		assert.equal(bcEl.props.count, 20);
		realmMod.disposeContext(ctx1);

		// Tiered mode with hotThreshold=5 promoting to Tier 2 JIT
		const jitScript = new realmMod.Script(tsxSource, {
			filename: 'Badge.tsx',
			rewriter,
			executionMode: 'tiered',
			hotThreshold: 5,
		});
		const ctx2 = realmMod.createContext(rt.getRealmGlobals());
		const jitEl = jitScript.runInContext(ctx2);
		assert.equal(jitScript.stats().tier, 'jit');
		assert.ok(jitScript.stats().jitPromotions >= 1);
		assert.equal(jitEl.props.label, 'hits');
		assert.equal(jitEl.props.count, 20);
		realmMod.disposeContext(ctx2);
	});

	test('runs React 19 hooks, use(Promise), Suspense, and lazy() inside StompVM and renders to VirtualDOM', async () => {
		const rt = rtMod.createReactRuntime();
		const doc = vdomMod.parseHTMLDocument(
			'<!doctype html><html><body></body></html>',
		);
		const host = doc.createElement('div');
		doc.body.appendChild(host);

		let resolveData;
		const dataPromise = new Promise((resolve) => {
			resolveData = resolve;
		});
		let resolveLazy;
		const lazyLoader = () =>
			new Promise((resolve) => {
				resolveLazy = resolve;
			});

		const tsxCode = `
			const ThemeCtx = createContext<string>('light');
			const LazyBanner = lazy(lazyLoader);

			function AsyncPanel() {
				const theme = use(ThemeCtx);
				const payload = use(dataPromise);
				const id = useId();
				return <p data-theme={theme} id={id}>loaded:{payload}</p>;
			}

			function Counter() {
				const [count, setCount] = useState<number>(1);
				const [optimisticCount, addOptimistic] = useOptimistic<number, number>(
					count,
					(cur: number, delta: number) => cur + delta,
				);
				const [isPending, startTransition] = useTransition();
				const doubled = useMemo<number>(() => count * 2, [count]);
				const clicksRef = useRef<number>(0);

				useEffect(() => {
					effectLog.push('count=' + count);
					return () => effectLog.push('cleanup=' + count);
				}, [count]);

				return (
					<div className="app" data-pending={isPending ? '1' : '0'}>
						<button
							id="inc"
							onClick={() => {
								clicksRef.current += 1;
								addOptimistic(10);
								startTransition(() => setCount((c: number) => c + 1));
							}}
						>
							count:{count}|opt:{optimisticCount}|x2:{doubled}
						</button>
						<ThemeCtx.Provider value="dark">
							<Suspense fallback={<span id="loading">Loading...</span>}>
								<AsyncPanel />
								<LazyBanner title="ready" />
							</Suspense>
						</ThemeCtx.Provider>
					</div>
				);
			}

			Counter;
		`;

		const effectLog = [];
		const script = new realmMod.Script(tsxCode, {
			filename: 'App.tsx',
			rewriter: rtMod.createReactRewriter({ injectImports: false }),
		});
		const ctx = realmMod.createContext({
			...rt.getRealmGlobals(),
			dataPromise,
			lazyLoader,
			effectLog,
		});

		const Counter = script.runInContext(ctx);
		const root = rt.createRoot(host, doc);
		root.render(rt.jsx(Counter, {}));

		// Initial render: Suspense shows fallback and effect ran for count=1
		assert.match(host.innerHTML, /count:1\|opt:1\|x2:2/);
		assert.match(host.innerHTML, /Loading\.\.\./);
		assert.deepEqual(effectLog, ['count=1']);

		// Click button inside VirtualDOM -> state updates and effect cleanup runs
		const btn = host.querySelector('#inc');
		assert.ok(btn);
		btn.dispatchEvent(new vdomMod.VirtualEvent('click', { bubbles: true }));
		assert.match(host.innerHTML, /count:2/);
		assert.match(host.innerHTML, /x2:4/);
		assert.deepEqual(effectLog, ['count=1', 'cleanup=1', 'count=2']);

		// Resolve dataPromise first -> AsyncPanel resolves, then LazyBanner suspends
		resolveData('ok-19');
		await new Promise((r) => setTimeout(r, 10));
		assert.equal(typeof resolveLazy, 'function');
		assert.match(host.innerHTML, /Loading\.\.\./);

		// Resolve lazy component -> Suspense reveals full resolved tree
		resolveLazy({
			default: (props) =>
				rt.jsx('em', { id: 'banner', children: `banner:${props.title}` }),
		});
		await new Promise((r) => setTimeout(r, 10));

		assert.equal(host.innerHTML.includes('Loading...'), false);
		assert.match(host.innerHTML, /data-theme="dark"/);
		assert.match(host.innerHTML, /loaded:ok-19/);
		assert.match(host.innerHTML, /banner:ready/);

		root.unmount();
		assert.equal(effectLog[effectLog.length - 1], 'cleanup=2');
		realmMod.disposeContext(ctx);
	});
});

describe('Fast Refresh HMR runtime + HmrEngine state preservation & hook-signature reset', () => {
	test('preserves component state across hot reload when hook signature is unchanged, and resets when signature changes', () => {
		const refresh = rtMod.createFastRefreshRuntime();
		const rt = rtMod.createReactRuntime(refresh);
		const hmr = new kernelMod.HmrEngine({ executionMode: 'native' });
		const bridge = rtMod.createFastRefreshHmrBridge(hmr, refresh, {
			globals: rt.getRealmGlobals(),
		});

		const doc = vdomMod.parseHTMLDocument(
			'<!doctype html><html><body></body></html>',
		);
		const container = doc.createElement('div');
		doc.body.appendChild(container);
		const cleanupLog = [];

		// v1: Counter with one useState hook and one useEffect
		const v1Source = `
			function Counter() {
				const [count, setCount] = useState<number>(0);
				useEffect(() => {
					return () => cleanupLog.push('v1-cleanup');
				}, []);
				return (
					<div className="counter-v1">
						<span id="val">v1:{count}</span>
						<button id="btn" onClick={() => setCount((c: number) => c + 1)}>+</button>
					</div>
				);
			}
			exports.Counter = Counter;
		`;

		const load1 = bridge.loadTsxModule('Counter.tsx', v1Source, {
			globals: { cleanupLog },
		});
		assert.equal(load1.hmr.ok, true);
		assert.deepEqual(load1.transform.registeredComponents, [
			'Counter.tsx#Counter',
		]);

		const root = rt.createRoot(container, doc);
		root.render(rt.jsx(load1.hmr.exports.Counter, {}));
		assert.match(container.innerHTML, /v1:0/);

		// Increment state twice -> count becomes 2
		container
			.querySelector('#btn')
			.dispatchEvent(new vdomMod.VirtualEvent('click', { bubbles: true }));
		container
			.querySelector('#btn')
			.dispatchEvent(new vdomMod.VirtualEvent('click', { bubbles: true }));
		assert.match(container.innerHTML, /v1:2/);

		// v2: Same hook signature, updated label & className -> MUST preserve count=2!
		const v2Source = `
			function Counter() {
				const [count, setCount] = useState<number>(0);
				useEffect(() => {
					return () => cleanupLog.push('v2-cleanup');
				}, []);
				return (
					<div className="counter-v2">
						<span id="val">v2-hot:{count}</span>
						<button id="btn" onClick={() => setCount((c: number) => c + 1)}>+</button>
					</div>
				);
			}
			exports.Counter = Counter;
		`;

		const load2 = bridge.updateTsxModule('Counter.tsx', v2Source, {
			globals: { cleanupLog },
		});
		assert.equal(load2.hmr.ok, true);
		assert.ok(load2.refresh !== null);
		assert.equal(load2.refresh.preservedFamilies.length, 1);
		assert.equal(load2.refresh.remountedFamilies.length, 0);
		assert.match(container.innerHTML, /counter-v2/);
		assert.match(container.innerHTML, /v2-hot:2/);
		assert.equal(root.stats().fastRefreshPreserved, 1);
		assert.equal(root.stats().fastRefreshRemounted, 0);

		// v3: Hook signature changes (added a new useState hook) -> MUST full-remount & reset state!
		const v3Source = `
			function Counter() {
				const [count, setCount] = useState<number>(0);
				const [step, setStep] = useState<number>(5);
				useEffect(() => {
					return () => cleanupLog.push('v3-cleanup');
				}, []);
				return (
					<div className="counter-v3">
						<span id="val">v3-reset:{count}:{step}</span>
						<button id="btn" onClick={() => setCount((c: number) => c + step)}>+</button>
					</div>
				);
			}
			exports.Counter = Counter;
		`;

		const load3 = bridge.updateTsxModule('Counter.tsx', v3Source, {
			globals: { cleanupLog },
		});
		assert.equal(load3.hmr.ok, true);
		assert.ok(load3.refresh !== null);
		assert.equal(load3.refresh.preservedFamilies.length, 0);
		assert.equal(load3.refresh.remountedFamilies.length, 1);
		assert.match(container.innerHTML, /v3-reset:0:5/);
		assert.equal(root.stats().fastRefreshRemounted, 1);
		assert.ok(cleanupLog.includes('v1-cleanup'));

		// Clicking button in v3 now increments by step=5
		container
			.querySelector('#btn')
			.dispatchEvent(new vdomMod.VirtualEvent('click', { bubbles: true }));
		assert.match(container.innerHTML, /v3-reset:5:5/);

		root.unmount();
		bridge.dispose();
		hmr.dispose();
	});

	test('tracks custom hook signatures for remount and rolls back on broken TSX update', () => {
		const refresh = rtMod.createFastRefreshRuntime();

		// Register custom hook v1 + component using it
		function useCustomV1() {
			return 1;
		}
		function PanelV1() {
			return null;
		}
		refresh.setSignature(useCustomV1, 'useState{a}');
		refresh.setSignature(PanelV1, 'useCustom{}', false, () => [useCustomV1]);
		refresh.register(PanelV1, 'Panel.tsx#Panel');

		// Update custom hook signature -> compareSignatures must request remount
		function useCustomV2() {
			return 2;
		}
		function PanelV2() {
			return null;
		}
		refresh.setSignature(useCustomV2, 'useState{a}\nuseRef{r}');
		refresh.setSignature(PanelV2, 'useCustom{}', false, () => [useCustomV2]);
		refresh.register(PanelV2, 'Panel.tsx#Panel');

		const cmp = refresh.compareSignatures(PanelV1, PanelV2);
		assert.equal(cmp.preserved, false);
		assert.equal(cmp.reason, 'signature-changed');

		const report = refresh.performReactRefresh();
		assert.ok(report !== null);
		assert.equal(report.remountedFamilies.length, 1);

		// HmrEngine rollback when updated TSX throws at runtime
		const hmr = new kernelMod.HmrEngine({ executionMode: 'native' });
		const rt = rtMod.createReactRuntime(refresh);
		const bridge = rtMod.createFastRefreshHmrBridge(hmr, refresh, {
			globals: rt.getRealmGlobals(),
		});

		const ok1 = bridge.loadTsxModule(
			'Safe.tsx',
			`function Safe() { return <p>ok</p>; } exports.Safe = Safe;`,
		);
		assert.equal(ok1.hmr.ok, true);

		const bad2 = bridge.updateTsxModule(
			'Safe.tsx',
			`throw new Error('broken-tsx-update');`,
		);
		assert.equal(bad2.hmr.ok, false);
		assert.equal(bad2.hmr.rolledBack, true);

		bridge.dispose();
		hmr.dispose();
	});

	test('transformReactTsx, createReactRewriter, and createFastRefreshHmrBridge accept null options', () => {
		const res = rtMod.transformReactTsx('const el = <div />;', null);
		assert.ok(res.code.includes('_jsx'));

		const rewriter = rtMod.createReactRewriter(null);
		const out = rewriter('const el = <span />;', {
			type: 'script',
			specifier: 'a.tsx',
		});
		assert.ok(out.code.includes('_jsx'));

		const hmr = new kernelMod.HmrEngine({ executionMode: 'native' });
		const refresh = rtMod.createFastRefreshRuntime();
		const bridge = rtMod.createFastRefreshHmrBridge(hmr, refresh, null);
		const loaded = bridge.loadTsxModule('Null.tsx', 'exports.v = 1;', null);
		assert.equal(loaded.hmr.ok, true);
		bridge.dispose();
		hmr.dispose();
	});
});
