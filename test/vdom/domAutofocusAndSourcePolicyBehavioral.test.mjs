import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const esbuild = require('esbuild');
const rootDir = fileURLToPath(new URL('../..', import.meta.url));

async function loadModules() {
	const dir = mkdtempSync(join(tmpdir(), 'stomp-autofocus-sourcepolicy-'));
	try {
		const out = join(dir, 'bundle.mjs');
		const ownStub = join(dir, 'ownCollections.mjs');
		writeFileSync(ownStub, `export const LazyWeakSet = WeakSet;\n`);
		const entry = join(dir, 'entry.mjs');
		writeFileSync(
			entry,
			`
export { autofocusFlush } from ${JSON.stringify(join(rootDir, 'src/inject/dom/autofocus.ts'))};
export { sourcePolicy } from ${JSON.stringify(join(rootDir, 'src/inject/dom/sourcePolicy.ts'))};
`,
		);
		await esbuild.build({
			entryPoints: [entry],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: out,
			plugins: [
				{
					name: 'stubs',
					setup(build) {
						build.onResolve({ filter: /ownCollections$/ }, () => ({
							path: ownStub,
						}));
					},
				},
			],
		});
		return await import(pathToFileURL(out).href);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function makeAutofocusHarness({
	isRealTop = false,
	readyState = 'loading',
	links = [],
	candidates = [],
	target = null,
	initialActive = null,
} = {}) {
	const frames = [];
	const body = { id: 'body' };
	let active = initialActive ?? body;

	const setActive = (el) => {
		active = el;
	};

	class HTMLElement {
		focus() {
			if (this.canFocus) setActive(this);
		}
	}
	class HTMLLinkElement {
		get sheet() {
			return this._sheet ?? null;
		}
		get disabled() {
			return !!this._disabled;
		}
	}
	class Document {
		get activeElement() {
			return active;
		}
		get body() {
			return body;
		}
		get readyState() {
			return readyState;
		}
		querySelectorAll(sel) {
			if (sel === '[autofocus]') return candidates;
			if (sel === 'link[rel~=stylesheet i]') return links;
			return [];
		}
		querySelector(sel) {
			return sel === ':target' ? target : null;
		}
	}

	const document = new Document();
	const global = {
		document,
		Document,
		HTMLElement,
		HTMLLinkElement,
		requestAnimationFrame(fn) {
			frames.push(fn);
			return frames.length;
		},
	};
	const client = {
		global,
		proxiedTop: isRealTop ? {} : global,
		parent: isRealTop ? global : {},
	};
	const makeEl = (id, canFocus) => {
		const el = new HTMLElement();
		el.id = id;
		el.canFocus = canFocus;
		return el;
	};
	const makeLink = (sheet, disabled = false) => {
		const el = new HTMLLinkElement();
		el._sheet = sheet;
		el._disabled = disabled;
		return el;
	};
	const drainFrame = () => {
		const fn = frames.shift();
		if (fn) fn();
	};
	return {
		client,
		frames,
		makeEl,
		makeLink,
		drainFrame,
		getActive: () => active,
	};
}

test('autofocusFlush returns null on real top, defers for pending stylesheet, and focuses first valid candidate once', async () => {
	const { autofocusFlush } = await loadModules();

	const top = makeAutofocusHarness({ isRealTop: true });
	assert.equal(autofocusFlush(top.client), null);

	const candidates = [];
	const links = [];
	const h2 = makeAutofocusHarness({ candidates, links });
	const skip = h2.makeEl('skip', false);
	const ok = h2.makeEl('ok', true);
	const link = h2.makeLink(null, false);
	candidates.push(skip, ok);
	links.push(link);
	const schedule = autofocusFlush(h2.client);
	assert.equal(typeof schedule, 'function');
	schedule();
	schedule(); // deduped
	assert.equal(h2.frames.length, 1);

	// pending stylesheet reschedules without focusing
	h2.drainFrame();
	assert.equal(h2.getActive().id, 'body');
	assert.equal(h2.frames.length, 1);

	// stylesheet loads -> focuses `ok` after skipping `skip`
	link._sheet = {};
	h2.drainFrame();
	assert.equal(h2.getActive().id, 'ok');
	schedule();
	assert.equal(h2.frames.length, 0);

	// document at :target does not steal focus
	const targeted = makeAutofocusHarness({
		candidates: [h2.makeEl('a', true)],
		target: { id: 'section' },
	});
	const sTarget = autofocusFlush(targeted.client);
	sTarget();
	targeted.drainFrame();
	assert.equal(targeted.getActive().id, 'body');
});

test('sourcePolicy honors rel=noreferrer word boundary, referrerpolicy allowlist, and form submitters', async () => {
	const { sourcePolicy } = await loadModules();

	assert.equal(sourcePolicy(null), '');
	assert.equal(sourcePolicy(undefined), '');

	const el = (nodeName, attrs = {}, form = null) => ({
		nodeName,
		form,
		getAttribute: (k) => attrs[k] ?? null,
	});

	assert.equal(
		sourcePolicy(
			el('A', { rel: 'noopener NOREFERRER', referrerpolicy: 'unsafe-url' }),
		),
		'no-referrer',
	);
	assert.equal(
		sourcePolicy(
			el('AREA', { rel: 'not-noreferrer', referrerpolicy: 'ORIGIN' }),
		),
		'origin',
	);
	assert.equal(sourcePolicy(el('A', { referrerpolicy: '__proto__' })), '');
	assert.equal(
		sourcePolicy(
			el(
				'BUTTON',
				{ rel: 'noreferrer', referrerpolicy: 'origin' },
				el('FORM', { rel: 'noreferrer' }),
			),
		),
		'no-referrer',
	);
	assert.equal(
		sourcePolicy(
			el(
				'BUTTON',
				{ rel: 'noreferrer', referrerpolicy: 'origin' },
				el('FORM', {}),
			),
		),
		'',
	);
});
