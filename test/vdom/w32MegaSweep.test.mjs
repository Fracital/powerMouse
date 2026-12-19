import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const bundlePath = `${outDir}w32-mega-sweep-bundle.mjs`;

await esbuild.build({
	entryPoints: [`${root}src/vdom/index.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundlePath,
	logLevel: 'silent',
});

const { ScopedStyleEngine, VdomWorkerRuntime, parseHTMLDocument } =
	await import(pathToFileURL(bundlePath).href);

describe('Wave 32: VirtualDOM live pseudo-class style cache invalidation', () => {
	test('input.checked and option.selected invalidate :checked and sibling combinator caches', () => {
		const doc = parseHTMLDocument(`
			<html><body>
				<div class="group">
					<input id="cb" type="checkbox">
					<label id="lbl" for="cb">Toggle</label>
					<div id="panel">Hidden</div>
				</div>
				<select id="sel">
					<option id="opt1" value="a">A</option>
					<option id="opt2" value="b">B</option>
				</select>
			</body></html>
		`);
		const engine = new ScopedStyleEngine('w32-checked');
		engine.addStylesheet(`
			#cb { opacity: 0.5; }
			#cb:checked { opacity: 1; }
			#lbl { color: rgb(100, 100, 100); }
			#cb:checked + #lbl { color: rgb(0, 128, 0); }
			#panel { display: none; }
			#cb:checked ~ #panel { display: block; }
			option { font-weight: 400; }
			option:checked { font-weight: 700; }
		`);

		const cb = doc.getElementById('cb');
		const lbl = doc.getElementById('lbl');
		const panel = doc.getElementById('panel');
		const opt2 = doc.getElementById('opt2');

		// Warm ScopedStyleEngine cache before live mutations.
		assert.equal(
			engine.getComputedStyle(cb).getPropertyValue('opacity'),
			'0.5',
		);
		assert.equal(
			engine.getComputedStyle(lbl).getPropertyValue('color'),
			'rgb(100, 100, 100)',
		);
		assert.equal(
			engine.getComputedStyle(panel).getPropertyValue('display'),
			'none',
		);
		assert.equal(
			engine.getComputedStyle(opt2).getPropertyValue('font-weight'),
			'400',
		);

		// Mutate live checked/selected state (no attribute mutation).
		const opt2VerBefore = opt2._ownStyleVer;
		cb.checked = true;
		opt2.selected = true;

		assert.equal(engine.getComputedStyle(cb).getPropertyValue('opacity'), '1');
		assert.equal(
			engine.getComputedStyle(lbl).getPropertyValue('color'),
			'rgb(0, 128, 0)',
		);
		assert.equal(
			engine.getComputedStyle(panel).getPropertyValue('display'),
			'block',
		);
		assert.ok(
			opt2._ownStyleVer > opt2VerBefore,
			'option.selected transition must bump _ownStyleVer',
		);

		// Uncheck and verify cache invalidates back.
		cb.checked = false;
		assert.equal(
			engine.getComputedStyle(cb).getPropertyValue('opacity'),
			'0.5',
		);
		assert.equal(
			engine.getComputedStyle(panel).getPropertyValue('display'),
			'none',
		);
	});

	test('showPopover/hidePopover invalidate :popover-open and following sibling caches', () => {
		const doc = parseHTMLDocument(`
			<html><body>
				<div id="menu" popover="auto">Menu</div>
				<div id="after">Sibling</div>
			</body></html>
		`);
		const engine = new ScopedStyleEngine('w32-popover');
		engine.addStylesheet(`
			#menu { display: none; }
			#menu:popover-open { display: block; }
			#after { opacity: 1; }
			#menu:popover-open + #after { opacity: 0.3; }
		`);

		const menu = doc.getElementById('menu');
		const after = doc.getElementById('after');

		assert.equal(
			engine.getComputedStyle(menu).getPropertyValue('display'),
			'none',
		);
		assert.equal(
			engine.getComputedStyle(after).getPropertyValue('opacity'),
			'1',
		);

		menu.showPopover();
		assert.equal(
			engine.getComputedStyle(menu).getPropertyValue('display'),
			'block',
		);
		assert.equal(
			engine.getComputedStyle(after).getPropertyValue('opacity'),
			'0.3',
		);

		menu.hidePopover();
		assert.equal(
			engine.getComputedStyle(menu).getPropertyValue('display'),
			'none',
		);
		assert.equal(
			engine.getComputedStyle(after).getPropertyValue('opacity'),
			'1',
		);
	});

	test('focus/blur invalidate :focus, :focus + sibling, and ancestor :focus-within caches', () => {
		const doc = parseHTMLDocument(`
			<html><body>
				<form id="form">
					<input id="a" type="text">
					<span id="hint">Hint</span>
					<input id="b" type="text">
				</form>
			</body></html>
		`);
		const engine = new ScopedStyleEngine('w32-focus');
		engine.addStylesheet(`
			#form { border-color: rgb(200, 200, 200); }
			#form:focus-within { border-color: rgb(0, 100, 255); }
			#a { outline-width: 0px; }
			#a:focus { outline-width: 2px; }
			#hint { display: none; }
			#a:focus + #hint { display: inline; }
		`);

		const form = doc.getElementById('form');
		const a = doc.getElementById('a');
		const hint = doc.getElementById('hint');

		assert.equal(
			engine.getComputedStyle(form).getPropertyValue('border-color'),
			'rgb(200, 200, 200)',
		);
		assert.equal(
			engine.getComputedStyle(a).getPropertyValue('outline-width'),
			'0px',
		);
		assert.equal(
			engine.getComputedStyle(hint).getPropertyValue('display'),
			'none',
		);

		a.focus();
		assert.equal(
			engine.getComputedStyle(form).getPropertyValue('border-color'),
			'rgb(0, 100, 255)',
		);
		assert.equal(
			engine.getComputedStyle(a).getPropertyValue('outline-width'),
			'2px',
		);
		assert.equal(
			engine.getComputedStyle(hint).getPropertyValue('display'),
			'inline',
		);

		a.blur();
		assert.equal(
			engine.getComputedStyle(form).getPropertyValue('border-color'),
			'rgb(200, 200, 200)',
		);
		assert.equal(
			engine.getComputedStyle(a).getPropertyValue('outline-width'),
			'0px',
		);
		assert.equal(
			engine.getComputedStyle(hint).getPropertyValue('display'),
			'none',
		);
	});
});

describe('Wave 32: ScopedCSS calc() box shorthands and case-insensitive VAR()', () => {
	test('resolves used content-box width/height with calc() inside padding and border shorthands', () => {
		const doc = parseHTMLDocument(`
			<html><body>
				<div id="card">Content</div>
			</body></html>
		`);
		const engine = new ScopedStyleEngine('w32-calc-box');
		engine.addStylesheet(`
			#card {
				display: block;
				padding: calc(10px + 2px) calc(4px + 6px);
				border: calc(1px + 1px) solid rgb(0, 0, 0);
			}
		`);
		const card = doc.getElementById('card');
		doc.setGeometryReader((nodeId) =>
			nodeId === card.nodeId ? { x: 0, y: 0, width: 300, height: 150 } : null,
		);

		// Horizontal trim: padding-left(10) + padding-right(10) + border-left(2) + border-right(2) = 24 -> 276px
		// Vertical trim: padding-top(12) + padding-bottom(12) + border-top(2) + border-bottom(2) = 28 -> 122px
		assert.equal(
			engine.getComputedStyle(card).getPropertyValue('width'),
			'276px',
		);
		assert.equal(
			engine.getComputedStyle(card).getPropertyValue('height'),
			'122px',
		);
	});

	test('resolves case-insensitive VAR() and Var() references in getComputedStyle', () => {
		const doc = parseHTMLDocument(`
			<html><body>
				<div id="box">Hello</div>
			</body></html>
		`);
		const engine = new ScopedStyleEngine('w32-var-case');
		engine.addStylesheet(`
			:root {
				--accent: rgb(255, 0, 128);
				--size: 20px;
				--pad: 8px;
			}
			#box {
				color: VAR(--accent);
				font-size: Var(--size);
				padding-left: VAR(--pad);
			}
		`);
		const box = doc.getElementById('box');
		const cs = engine.getComputedStyle(box);
		assert.equal(cs.getPropertyValue('color'), 'rgb(255, 0, 128)');
		assert.equal(cs.getPropertyValue('font-size'), '20px');
		assert.equal(cs.getPropertyValue('padding-left'), '8px');
		const obj = cs.toObject();
		assert.equal(obj.color, 'rgb(255, 0, 128)');
		assert.equal(obj['padding-left'], '8px');
	});
});

describe('Wave 32: VdomWorkerRuntime host scroll & focus sync', () => {
	async function createLoadedRuntime(url, html) {
		const posted = [];
		let resolveLoad;
		const loadDone = new Promise((r) => {
			resolveLoad = r;
		});
		const runtime = new VdomWorkerRuntime(
			(msg) => {
				posted.push(msg);
				if (
					msg &&
					(msg.type === 'STOMP_LOAD_STATE' ||
						msg.type === 'LOAD_STATE' ||
						msg.kind === 'LOAD_STATE') &&
					msg.loading === false
				) {
					resolveLoad();
				}
			},
			{ useWireProtocol: false },
		);
		runtime.handleMessage({
			type: 'INIT',
			tabId: `w32-${Math.random().toString(36).slice(2, 8)}`,
			url,
			origin: new URL(url).origin,
		});
		runtime.handleMessage({
			type: 'LOAD_HTML',
			url,
			html,
		});
		let timer;
		try {
			await Promise.race([
				loadDone,
				new Promise((_, rej) => {
					timer = setTimeout(
						() => rej(new Error('Timed out waiting for LOAD_STATE')),
						5000,
					);
				}),
			]);
		} finally {
			clearTimeout(timer);
		}
		return { runtime, posted };
	}

	test('host root scroll clears programmatic _liveScrollTopDirty on documentElement and body', async () => {
		const { runtime } = await createLoadedRuntime(
			'https://www.wikihow.com/Main-Page',
			'<html><body><div style="height:5000px">Tall</div></body></html>',
		);

		const doc = runtime.doc;
		assert.ok(doc && doc.documentElement && doc.body);

		// Simulate page script resetting scrollTop = 0 during boot (sets _liveScrollTopDirty = true).
		doc.documentElement.scrollTop = 0;
		doc.body.scrollTop = 0;
		assert.equal(doc.documentElement.scrollTop, 0);

		// Now host reports a real user scroll to y = 1600 on root (nodeId = 0).
		runtime.handleMessage({
			type: 'EVENT',
			event: {
				type: 'scroll',
				nodeId: 0,
				scrollTop: 1600,
				scrollLeft: 24,
			},
		});

		assert.equal(doc.documentElement.scrollTop, 1600);
		assert.equal(doc.documentElement.scrollLeft, 24);
		assert.equal(doc.body.scrollTop, 1600);
		assert.equal(doc.body.scrollLeft, 24);

		// Also verify element-targeted scroll on documentElement syncs body too.
		runtime.handleMessage({
			type: 'EVENT',
			event: {
				type: 'scroll',
				nodeId: doc.documentElement.nodeId,
				scrollTop: 2200,
				scrollLeft: 0,
			},
		});
		assert.equal(doc.documentElement.scrollTop, 2200);
		assert.equal(doc.body.scrollTop, 2200);
		runtime.handleMessage({ type: 'DESTROY' });
	});

	test('host focus/blur domEvents invalidate :focus and :focus-within computed styles', async () => {
		const { runtime } = await createLoadedRuntime(
			'https://www.pinterest.com/',
			`<html><head><style>
				#wrap { opacity: 0.7; }
				#wrap:focus-within { opacity: 1; }
				#email { border-width: 1px; }
				#email:focus { border-width: 3px; }
			</style></head><body><div id="wrap"><input id="email" type="email"></div></body></html>`,
		);

		const doc = runtime.doc;
		const wrap = doc.getElementById('wrap');
		const email = doc.getElementById('email');
		const styleEngine = runtime.styleEngine;
		assert.ok(wrap && email && styleEngine);

		assert.equal(
			styleEngine.getComputedStyle(wrap).getPropertyValue('opacity'),
			'0.7',
		);
		assert.equal(
			styleEngine.getComputedStyle(email).getPropertyValue('border-width'),
			'1px',
		);

		runtime.handleMessage({
			type: 'EVENT',
			event: { type: 'focus', nodeId: email.nodeId },
		});
		assert.equal(
			styleEngine.getComputedStyle(wrap).getPropertyValue('opacity'),
			'1',
		);
		assert.equal(
			styleEngine.getComputedStyle(email).getPropertyValue('border-width'),
			'3px',
		);

		runtime.handleMessage({
			type: 'EVENT',
			event: { type: 'blur', nodeId: email.nodeId },
		});
		assert.equal(
			styleEngine.getComputedStyle(wrap).getPropertyValue('opacity'),
			'0.7',
		);
		assert.equal(
			styleEngine.getComputedStyle(email).getPropertyValue('border-width'),
			'1px',
		);
		runtime.handleMessage({ type: 'DESTROY' });
	});
});
