import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });

const bundlePath = `${outDir}worker-broad-fidelity-bundle.mjs`;

await esbuild.build({
	stdin: {
		contents: `
			export * from './src/vdom/index.ts';
			export { StompRealm } from './src/realm/StompRealm.ts';
		`,
		resolveDir: root,
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundlePath,
	logLevel: 'silent',
});

const vdom = await import(pathToFileURL(bundlePath).href);
const {
	bindWorkerDomToRealm,
	encodeWireFrame,
	parseHTMLDocument,
	ScopedStyleEngine,
	StompRealm,
	VdomWorkerRuntime,
	WIRE_OP,
} = vdom;

function createBoundGuest(
	html = '<!doctype html><html><body></body></html>',
	url = 'https://example.test/page',
) {
	const doc = parseHTMLDocument(html, { url });
	const mutations = [];
	doc.setMutationSink((ev) => mutations.push(ev));
	const styleEngine = new ScopedStyleEngine();
	const realm = new StompRealm();
	const submitted = [];
	const handle = bindWorkerDomToRealm(realm, {
		doc,
		styleEngine,
		url,
		origin: new URL(url).origin,
		onFormSubmit: (form, submitter) => submitted.push({ form, submitter }),
	});
	return {
		doc,
		realm,
		handle,
		mutations,
		submitted,
		eval: (code) => JSON.parse(realm.evaluate(`JSON.stringify(${code})`)),
		evalAsync: async (code) => {
			let resolved;
			realm.evaluate(`
				(async () => {
					const __r = await (${code});
					globalThis.__testResultJson = JSON.stringify(__r);
				})();
				undefined;
			`);
			for (let i = 0; i < 50; i++) {
				const raw = realm.evaluate('globalThis.__testResultJson ?? ""');
				if (raw) {
					realm.evaluate('delete globalThis.__testResultJson');
					resolved = JSON.parse(raw);
					break;
				}
				await new Promise((r) => setTimeout(r, 10));
			}
			return resolved;
		},
		dispose: () => {
			handle.dispose();
			realm.dispose();
		},
	};
}

function createWorkerHarness() {
	const posted = [];
	const runtime = new VdomWorkerRuntime((msg) => {
		posted.push(msg);
	});
	const sendToWorker = (op, payload) => {
		const frame = encodeWireFrame(op, payload);
		runtime.handleMessage(frame);
	};
	return { runtime, posted, sendToWorker };
}

test('<dialog>: show, showModal, close, cancel on Escape, method="dialog", and host open sync', () => {
	const g = createBoundGuest(`
		<html><body>
			<dialog id="dlg">
				<form method="dialog" id="dlg-form">
					<button type="submit" id="dlg-ok" value="accepted">OK</button>
				</form>
			</dialog>
		</body></html>
	`);
	try {
		const result = g.eval(`
			(() => {
				const dlg = document.getElementById('dlg');
				const events = [];
				dlg.addEventListener('cancel', (e) => {
					events.push('cancel:' + e.cancelable);
					if (dlg.dataset.blockCancel === '1') e.preventDefault();
				});
				dlg.addEventListener('close', () => {
					events.push('close:' + dlg.returnValue);
				});

				// 1. show() and close(returnValue)
				dlg.show();
				const openAfterShow = dlg.open && dlg.hasAttribute('open');
				dlg.close('first');
				const closedAfterFirst = !dlg.open && !dlg.hasAttribute('open') && dlg.returnValue === 'first';

				// 2. showModal() + Escape blocked by cancel.preventDefault()
				dlg.showModal();
				const openAfterModal = dlg.open && dlg.hasAttribute('open');
				dlg.dataset.blockCancel = '1';
				dlg.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
				const stillOpenWhenCancelPrevented = dlg.open;

				// 3. Escape allowed -> fires cancel then close
				dlg.dataset.blockCancel = '0';
				dlg.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
				const closedAfterEscape = !dlg.open;

				// 4. <form method="dialog"> submit closes dialog with submitter's value
				dlg.showModal();
				const btn = document.getElementById('dlg-ok');
				document.getElementById('dlg-form').requestSubmit(btn);
				const closedByForm = !dlg.open && dlg.returnValue === 'accepted';

				return {
					openAfterShow,
					closedAfterFirst,
					openAfterModal,
					stillOpenWhenCancelPrevented,
					closedAfterEscape,
					closedByForm,
					events,
				};
			})()
		`);
		assert.equal(result.openAfterShow, true);
		assert.equal(result.closedAfterFirst, true);
		assert.equal(result.openAfterModal, true);
		assert.equal(result.stillOpenWhenCancelPrevented, true);
		assert.equal(result.closedAfterEscape, true);
		assert.equal(result.closedByForm, true);
		assert.deepEqual(result.events, [
			'close:first',
			'cancel:true',
			'cancel:true',
			'close:first',
			'close:accepted',
		]);

		// Host DOM mutation log received open setAttribute / removeAttribute mutations
		const openSets = g.mutations.filter(
			(m) => m.kind === 'setAttribute' && m.name === 'open',
		);
		const openRemoves = g.mutations.filter(
			(m) => m.kind === 'removeAttribute' && m.name === 'open',
		);
		assert.ok(openSets.length >= 3, 'expected open setAttribute mutations');
		assert.ok(
			openRemoves.length >= 3,
			'expected open removeAttribute mutations',
		);
	} finally {
		g.dispose();
	}
});

test('Popover API: popover IDL, showPopover/hidePopover/togglePopover, ToggleEvent, light-dismiss, and popovertarget', () => {
	const g = createBoundGuest(`
		<html><body>
			<button id="btn-toggle" popovertarget="pop-a">Toggle A</button>
			<button id="btn-show" popovertarget="pop-a" popovertargetaction="show">Show A</button>
			<button id="btn-hide" popovertarget="pop-a" popovertargetaction="hide">Hide A</button>
			<div id="pop-a" popover>Popover A</div>
			<div id="pop-b" popover="auto">Popover B</div>
			<div id="pop-manual" popover="manual">Manual Popover</div>
			<div id="outside">Outside</div>
		</body></html>
	`);
	try {
		const res = g.eval(`
			(() => {
				const popA = document.getElementById('pop-a');
				const popB = document.getElementById('pop-b');
				const popManual = document.getElementById('pop-manual');
				const outside = document.getElementById('outside');
				const btnToggle = document.getElementById('btn-toggle');
				const btnShow = document.getElementById('btn-show');
				const btnHide = document.getElementById('btn-hide');

				const idlValues = [popA.popover, popB.popover, popManual.popover, outside.popover];
				const log = [];
				popA.addEventListener('beforetoggle', (e) => {
					log.push('before:' + e.oldState + '->' + e.newState + ':' + (e instanceof ToggleEvent) + ':' + e.cancelable);
					if (popA.dataset.block === '1') e.preventDefault();
				});
				popA.addEventListener('toggle', (e) => {
					log.push('toggle:' + e.oldState + '->' + e.newState + ':' + (e instanceof ToggleEvent));
				});

				// Cancelable beforetoggle blocks showPopover
				popA.dataset.block = '1';
				popA.showPopover();
				const blockedHidden = !popA.checkVisibility();
				popA.dataset.block = '0';

				// Button popovertargetaction="show" opens popA
				btnShow.click();
				const openAfterBtnShow = popA.checkVisibility();

				// Opening popB ('auto') light-dismisses sibling popA ('auto')
				popB.showPopover();
				const popADismissedByB = !popA.checkVisibility() && popB.checkVisibility();

				// Manual popover stays open when clicking outside, auto popB is light-dismissed
				popManual.showPopover();
				outside.click();
				const afterOutsideClick = {
					popBHidden: !popB.checkVisibility(),
					manualStillOpen: popManual.checkVisibility(),
				};

				// togglePopover(force) + button toggle/hide
				const toggledOn = popA.togglePopover(true);
				const toggledOff = popA.togglePopover(false);
				btnToggle.click();
				const afterBtnToggleOpen = popA.checkVisibility();
				btnHide.click();
				const afterBtnHideClosed = !popA.checkVisibility();

				// Escape light-dismisses auto popover
				popA.showPopover();
				outside.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
				const closedByEscape = !popA.checkVisibility();

				// Calling showPopover on non-popover throws NotSupportedError
				let nonPopoverError = '';
				try { outside.showPopover(); } catch (err) { nonPopoverError = err.name; }

				return {
					idlValues,
					blockedHidden,
					openAfterBtnShow,
					popADismissedByB,
					afterOutsideClick,
					toggledOn,
					toggledOff,
					afterBtnToggleOpen,
					afterBtnHideClosed,
					closedByEscape,
					nonPopoverError,
					btnTargetMatches: btnToggle.popoverTargetElement === popA && btnHide.popoverTargetAction === 'hide',
					log,
				};
			})()
		`);

		assert.deepEqual(res.idlValues, ['auto', 'auto', 'manual', null]);
		assert.equal(res.blockedHidden, true);
		assert.equal(res.openAfterBtnShow, true);
		assert.equal(res.popADismissedByB, true);
		assert.deepEqual(res.afterOutsideClick, {
			popBHidden: true,
			manualStillOpen: true,
		});
		assert.equal(res.toggledOn, true);
		assert.equal(res.toggledOff, false);
		assert.equal(res.afterBtnToggleOpen, true);
		assert.equal(res.afterBtnHideClosed, true);
		assert.equal(res.closedByEscape, true);
		assert.equal(res.nonPopoverError, 'NotSupportedError');
		assert.equal(res.btnTargetMatches, true);
		assert.equal(res.log[0], 'before:closed->open:true:true');
		assert.equal(res.log[1], 'before:closed->open:true:true');
		assert.equal(res.log[2], 'toggle:closed->open:true');
	} finally {
		g.dispose();
	}
});

test('<details>/<summary>: click toggles open, fires ToggleEvent, and named accordion closes siblings', () => {
	const g = createBoundGuest(`
		<html><body>
			<details id="d1" name="acc">
				<summary id="s1"><span id="s1-label">Summary 1</span></summary>
				<p>Body 1</p>
			</details>
			<details id="d2" name="acc">
				<summary id="s2">Summary 2</summary>
				<p>Body 2</p>
			</details>
		</body></html>
	`);
	try {
		const res = g.eval(`
			(() => {
				const d1 = document.getElementById('d1');
				const d2 = document.getElementById('d2');
				const s1Label = document.getElementById('s1-label');
				const s2 = document.getElementById('s2');
				const d1Events = [];
				const d2Events = [];
				d1.addEventListener('toggle', (e) => d1Events.push(e.oldState + '->' + e.newState));
				d2.addEventListener('toggle', (e) => d2Events.push(e.oldState + '->' + e.newState));

				// Clicking nested span inside <summary> opens d1
				s1Label.click();
				const d1Open = d1.open && d1.hasAttribute('open');

				// Clicking s2 opens d2 and closes d1 because of shared name="acc"
				s2.click();
				const afterS2 = { d1Open: d1.open, d2Open: d2.open };

				// Clicking s2 again closes d2
				s2.click();
				const afterS2Close = d2.open;

				return { d1Open, afterS2, afterS2Close, d1Events, d2Events };
			})()
		`);
		assert.equal(res.d1Open, true);
		assert.deepEqual(res.afterS2, { d1Open: false, d2Open: true });
		assert.equal(res.afterS2Close, false);
		assert.deepEqual(res.d1Events, ['closed->open', 'open->closed']);
		assert.deepEqual(res.d2Events, ['closed->open', 'open->closed']);
	} finally {
		g.dispose();
	}
});

test('Interactive Forms: FormData(form, submitter), requestSubmit(submitter), and Enter-in-input submission', () => {
	const g = createBoundGuest(`
		<html><body>
			<form id="f" action="/search">
				<input id="q" name="q" value="hello" />
				<textarea name="bio">line1</textarea>
				<input type="checkbox" name="agree" value="yes" checked />
				<input type="checkbox" name="opt" value="no" />
				<input type="radio" name="plan" value="free" />
				<input type="radio" name="plan" value="pro" checked />
				<select name="lang">
					<option value="en">EN</option>
					<option value="fr" selected>FR</option>
				</select>
				<select name="tags" multiple>
					<option value="a" selected>A</option>
					<option value="b">B</option>
					<option value="c" selected>C</option>
				</select>
				<input name="ignored" value="x" disabled />
				<fieldset disabled><input name="fs_ignored" value="y" /></fieldset>
				<button id="sub1" type="submit" name="action" value="go">Go</button>
				<button id="sub2" type="submit" name="action" value="lucky">Lucky</button>
			</form>
		</body></html>
	`);
	try {
		const res = g.eval(`
			(() => {
				const form = document.getElementById('f');
				const q = document.getElementById('q');
				const sub1 = document.getElementById('sub1');
				const sub2 = document.getElementById('sub2');

				const fd = new FormData(form, sub2);
				const entries = Array.from(fd.entries());

				const submitLog = [];
				form.addEventListener('submit', (e) => {
					submitLog.push({
						isSubmitEvent: e instanceof SubmitEvent,
						cancelable: e.cancelable,
						submitterId: e.submitter ? e.submitter.id : null,
					});
					e.preventDefault();
				});

				// requestSubmit with explicit submitter
				form.requestSubmit(sub2);

				// Pressing Enter inside single-line <input> triggers requestSubmit with default submitter
				q.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));

				return { entries, submitLog };
			})()
		`);
		assert.deepEqual(res.entries, [
			['q', 'hello'],
			['bio', 'line1'],
			['agree', 'yes'],
			['plan', 'pro'],
			['lang', 'fr'],
			['tags', 'a'],
			['tags', 'c'],
			['action', 'lucky'],
		]);
		assert.deepEqual(res.submitLog, [
			{ isSubmitEvent: true, cancelable: true, submitterId: 'sub2' },
			{ isSubmitEvent: true, cancelable: true, submitterId: 'sub1' },
		]);
	} finally {
		g.dispose();
	}
});

test('SPA History: pushState/replaceState/back/forward/go fire popstate and HashChangeEvent', async () => {
	const g = createBoundGuest(
		'<html><body></body></html>',
		'https://example.test/app',
	);
	try {
		const res = await g.evalAsync(`
			(async () => {
				const log = [];
				window.addEventListener('popstate', (e) => {
					log.push({ type: 'popstate', state: e.state, href: location.href });
				});
				window.addEventListener('hashchange', (e) => {
					log.push({
						type: 'hashchange',
						isHashChangeEvent: e instanceof HashChangeEvent,
						oldURL: e.oldURL,
						newURL: e.newURL,
					});
				});

				history.pushState({ step: 1 }, '', '/app#section1');
				history.pushState({ step: 2 }, '', '/app#section2');
				history.replaceState({ step: 2, replaced: true }, '', '/app#section2b');

				history.back();
				await Promise.resolve();
				const afterBack = { href: location.href, state: history.state };

				history.forward();
				await Promise.resolve();
				const afterForward = { href: location.href, state: history.state };

				history.go(-2);
				await Promise.resolve();
				const afterGoMinus2 = { href: location.href, state: history.state };

				return { afterBack, afterForward, afterGoMinus2, log };
			})()
		`);

		assert.equal(res.afterBack.href, 'https://example.test/app#section1');
		assert.deepEqual(res.afterBack.state, { step: 1 });
		assert.equal(res.afterForward.href, 'https://example.test/app#section2b');
		assert.deepEqual(res.afterForward.state, { step: 2, replaced: true });
		assert.equal(res.afterGoMinus2.href, 'https://example.test/app');
		assert.equal(res.afterGoMinus2.state, null);

		const hashEvents = res.log.filter((x) => x.type === 'hashchange');
		const popEvents = res.log.filter((x) => x.type === 'popstate');
		assert.equal(popEvents.length, 3);
		assert.equal(hashEvents.length, 3);
		assert.equal(hashEvents[0].isHashChangeEvent, true);
		assert.equal(hashEvents[0].oldURL, 'https://example.test/app#section2b');
		assert.equal(hashEvents[0].newURL, 'https://example.test/app#section1');
	} finally {
		g.dispose();
	}
});

test('Pointer, Drag, DataTransfer, Clipboard, checkVisibility, AbortSignal.any/timeout, CSS.supports', async () => {
	const g = createBoundGuest(`
		<html><body>
			<div id="box">Box</div>
			<div id="hidden-attr" hidden>Hidden</div>
			<div id="display-none" style="display: none"><span id="child-in-none">X</span></div>
			<div id="zero-op" style="opacity: 0">Op</div>
			<div id="vis-hidden" style="visibility: hidden">Vis</div>
		</body></html>
	`);
	try {
		const res = await g.evalAsync(`
			(async () => {
				const box = document.getElementById('box');

				// PointerEvent & Pointer Capture
				const pe = new PointerEvent('pointerdown', {
					pointerId: 7,
					pointerType: 'pen',
					pressure: 0.75,
					width: 12,
					height: 14,
					isPrimary: true,
				});
				const pointerProps = {
					pointerId: pe.pointerId,
					pointerType: pe.pointerType,
					pressure: pe.pressure,
					width: pe.width,
					height: pe.height,
					isPrimary: pe.isPrimary,
				};
				const beforeCap = box.hasPointerCapture(7);
				box.setPointerCapture(7);
				const duringCap = box.hasPointerCapture(7);
				box.releasePointerCapture(7);
				const afterCap = box.hasPointerCapture(7);

				// DragEvent & DataTransfer & ClipboardEvent
				const dt = new DataTransfer();
				dt.setData('text', 'hello world');
				dt.setData('text/html', '<b>hello</b>');
				dt.dropEffect = 'copy';
				dt.effectAllowed = 'all';
				dt.setDragImage(box, 0, 0);
				const dtPlain = dt.getData('text/plain');
				const dtTypes = Array.from(dt.types);
				const de = new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true });
				const ce = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
				dt.clearData('text/html');
				const dtAfterClear = dt.getData('text/html');

				// Element.checkVisibility
				const detached = document.createElement('div');
				const visibility = {
					box: box.checkVisibility(),
					detached: detached.checkVisibility(),
					hiddenAttr: document.getElementById('hidden-attr').checkVisibility(),
					childInNone: document.getElementById('child-in-none').checkVisibility(),
					zeroOpDefault: document.getElementById('zero-op').checkVisibility(),
					zeroOpChecked: document.getElementById('zero-op').checkVisibility({ checkOpacity: true }),
					visHiddenDefault: document.getElementById('vis-hidden').checkVisibility(),
					visHiddenChecked: document.getElementById('vis-hidden').checkVisibility({ checkVisibilityCSS: true }),
				};

				// AbortSignal.any & AbortSignal.timeout
				const c1 = new AbortController();
				const c2 = new AbortController();
				const combined = AbortSignal.any([c1.signal, c2.signal]);
				const beforeAbort = combined.aborted;
				c2.abort('boom');
				const afterAbort = { aborted: combined.aborted, reason: combined.reason };
				const timed = AbortSignal.timeout(15);
				const timedBefore = timed.aborted;
				await new Promise((r) => setTimeout(r, 40));
				const timedAfter = timed.aborted;

				// CSS.supports
				const cssSupports = {
					grid: CSS.supports('display', 'grid'),
					bogusDisplay: CSS.supports('display', 'not-a-display'),
					bogusProp: CSS.supports('not-a-real-prop', '10px'),
					containerType: CSS.supports('container-type', 'inline-size'),
					aspectRatio: CSS.supports('aspect-ratio', '16 / 9'),
					condAnd: CSS.supports('(display: flex) and (container-type: inline-size)'),
					condNot: CSS.supports('not (display: bogus)'),
					condSelectorHas: CSS.supports('selector(:has(a))'),
					bogusPosition: CSS.supports('position', 'nowhere'),
				};

				return {
					pointerProps,
					capture: { beforeCap, duringCap, afterCap },
					dragClip: {
						dtPlain,
						dtTypes,
						deMatch: de instanceof DragEvent && de.dataTransfer === dt,
						ceMatch: ce instanceof ClipboardEvent && ce.clipboardData === dt,
						dtAfterClear,
					},
					visibility,
					abort: { beforeAbort, afterAbort, timedBefore, timedAfter },
					cssSupports,
				};
			})()
		`);

		assert.deepEqual(res.pointerProps, {
			pointerId: 7,
			pointerType: 'pen',
			pressure: 0.75,
			width: 12,
			height: 14,
			isPrimary: true,
		});
		assert.deepEqual(res.capture, {
			beforeCap: false,
			duringCap: true,
			afterCap: false,
		});
		assert.equal(res.dragClip.dtPlain, 'hello world');
		assert.deepEqual(res.dragClip.dtTypes, ['text/plain', 'text/html']);
		assert.equal(res.dragClip.deMatch, true);
		assert.equal(res.dragClip.ceMatch, true);
		assert.equal(res.dragClip.dtAfterClear, '');
		assert.deepEqual(res.visibility, {
			box: true,
			detached: false,
			hiddenAttr: false,
			childInNone: false,
			zeroOpDefault: true,
			zeroOpChecked: false,
			visHiddenDefault: true,
			visHiddenChecked: false,
		});
		assert.equal(res.abort.beforeAbort, false);
		assert.deepEqual(res.abort.afterAbort, { aborted: true, reason: 'boom' });
		assert.equal(res.abort.timedBefore, false);
		assert.equal(res.abort.timedAfter, true);
		assert.deepEqual(res.cssSupports, {
			grid: true,
			bogusDisplay: false,
			bogusProp: false,
			containerType: true,
			aspectRatio: true,
			condAnd: true,
			condNot: true,
			condSelectorHas: true,
			bogusPosition: false,
		});
	} finally {
		g.dispose();
	}
});

test('VdomWorkerRuntime forwards PointerEvent fields, DragEvent, ClipboardEvent, and Enter requestSubmit', () => {
	const { runtime, sendToWorker } = createWorkerHarness();
	try {
		sendToWorker(WIRE_OP.INIT, {
			tabId: 1,
			url: 'https://example.test/form',
			html: `<!doctype html><html><body>
				<div id="target">Target</div>
				<form id="f" action="/go">
					<input id="inp" name="q" value="abc" />
					<button id="btn" type="submit" name="ok" value="1">Submit</button>
				</form>
				<script>
					window.__log = [];
					const t = document.getElementById('target');
					t.addEventListener('pointerdown', (e) => {
						window.__log.push(['pointer', e.pointerId, e.pointerType, e.pressure, e.width, e.height, e.isPrimary]);
					});
					t.addEventListener('drop', (e) => {
						window.__log.push(['drop', e instanceof DragEvent, e.dataTransfer ? e.dataTransfer.getData('text/plain') : null]);
					});
					t.addEventListener('paste', (e) => {
						window.__log.push(['paste', e instanceof ClipboardEvent, e.clipboardData ? e.clipboardData.getData('text/plain') : null]);
					});
					document.getElementById('f').addEventListener('submit', (e) => {
						window.__log.push(['submit', e instanceof SubmitEvent, e.submitter ? e.submitter.id : null]);
						e.preventDefault();
					});
				</script>
			</body></html>`,
		});

		const targetNode = runtime.doc.getElementById('target');
		const inpNode = runtime.doc.getElementById('inp');
		assert.ok(targetNode);
		assert.ok(inpNode);

		sendToWorker(WIRE_OP.EVENT, {
			type: 'pointerdown',
			nodeId: targetNode.nodeId,
			bubbles: true,
			cancelable: true,
			pointerId: 3,
			pointerType: 'touch',
			pressure: 0.9,
			width: 20,
			height: 22,
			isPrimary: true,
		});
		sendToWorker(WIRE_OP.EVENT, {
			type: 'drop',
			nodeId: targetNode.nodeId,
			bubbles: true,
			cancelable: true,
			data: 'dropped-text',
		});
		sendToWorker(WIRE_OP.EVENT, {
			type: 'paste',
			nodeId: targetNode.nodeId,
			bubbles: true,
			cancelable: true,
			data: 'pasted-text',
		});
		sendToWorker(WIRE_OP.EVENT, {
			type: 'keydown',
			nodeId: inpNode.nodeId,
			bubbles: true,
			cancelable: true,
			key: 'Enter',
			code: 'Enter',
		});

		const log = JSON.parse(
			runtime.realm.evaluate('JSON.stringify(window.__log)'),
		);
		assert.deepEqual(log, [
			['pointer', 3, 'touch', 0.9, 20, 22, true],
			['drop', true, 'dropped-text'],
			['paste', true, 'pasted-text'],
			['submit', true, 'btn'],
		]);
	} finally {
		runtime.dispose();
	}
});

test('MutationObserver: attributeOldValue, characterDataOldValue, attributeFilter, subtree, and spec validation', async () => {
	const g = createBoundGuest(`
		<html><body>
			<div id="root"><span id="child" data-a="1" data-b="2">init</span></div>
		</body></html>
	`);
	try {
		const res = await g.evalAsync(`
			(async () => {
				const root = document.getElementById('root');
				const child = document.getElementById('child');
				const text = child.firstChild;

				// Spec TypeError checks
				let badAttrErr = '';
				try {
					new MutationObserver(() => {}).observe(root, { attributes: false, attributeOldValue: true });
				} catch (e) { badAttrErr = e.name; }

				let badCharErr = '';
				try {
					new MutationObserver(() => {}).observe(root, { characterData: false, characterDataOldValue: true });
				} catch (e) { badCharErr = e.name; }

				const records = [];
				const mo = new MutationObserver((list) => {
					for (const r of list) {
						records.push({
							type: r.type,
							targetId: r.target.id || r.target.nodeName,
							attr: r.attributeName,
							ns: r.attributeNamespace,
							oldValue: r.oldValue,
						});
					}
				});
				mo.observe(root, {
					subtree: true,
					attributes: true,
					attributeOldValue: true,
					attributeFilter: ['data-a'],
					characterData: true,
					characterDataOldValue: true,
				});

				child.setAttribute('data-a', '10');
				child.setAttribute('data-a', '10'); // same-value set still queues record per DOM spec
				child.setAttribute('data-b', '20'); // filtered out by attributeFilter
				child.removeAttribute('data-a');
				text.data = 'next';
				text.data = 'next'; // same-value characterData write still queues record per DOM spec

				await Promise.resolve();
				mo.disconnect();

				return { badAttrErr, badCharErr, records };
			})()
		`);

		assert.equal(res.badAttrErr, 'TypeError');
		assert.equal(res.badCharErr, 'TypeError');
		assert.deepEqual(res.records, [
			{
				type: 'attributes',
				targetId: 'child',
				attr: 'data-a',
				ns: null,
				oldValue: '1',
			},
			{
				type: 'attributes',
				targetId: 'child',
				attr: 'data-a',
				ns: null,
				oldValue: '10',
			},
			{
				type: 'attributes',
				targetId: 'child',
				attr: 'data-a',
				ns: null,
				oldValue: '10',
			},
			{
				type: 'characterData',
				targetId: '#text',
				attr: null,
				ns: null,
				oldValue: 'init',
			},
			{
				type: 'characterData',
				targetId: '#text',
				attr: null,
				ns: null,
				oldValue: 'next',
			},
		]);
	} finally {
		g.dispose();
	}
});
