import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadBox() {
	const outDir = join(
		tmpdir(),
		`stomp-omnibox-box-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'box.mjs');
	await esbuild.build({
		entryPoints: ['src/omnibox/box.ts'],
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

function makeFakeElement(tag) {
	const attrs = new Map();
	const listeners = new Map();
	const children = [];
	const el = {
		tagName: tag.toUpperCase(),
		id: '',
		className: '',
		textContent: '',
		value: '',
		autocomplete: '',
		spellcheck: true,
		setAttribute(k, v) {
			attrs.set(k, String(v));
		},
		getAttribute(k) {
			return attrs.get(k) ?? null;
		},
		removeAttribute(k) {
			attrs.delete(k);
		},
		toggleAttribute(k, force) {
			const next = force !== undefined ? Boolean(force) : !attrs.has(k);
			if (next) attrs.set(k, '');
			else attrs.delete(k);
			return next;
		},
		addEventListener(type, fn) {
			const list = listeners.get(type) ?? [];
			list.push(fn);
			listeners.set(type, list);
		},
		removeEventListener(type, fn) {
			const list = listeners.get(type);
			if (!list) return;
			listeners.set(
				type,
				list.filter((f) => f !== fn),
			);
		},
		dispatch(type, extra = {}) {
			const ev = {
				type,
				target: el,
				defaultPrevented: false,
				preventDefault() {
					this.defaultPrevented = true;
				},
				stopImmediatePropagation() {},
				stopPropagation() {},
				...extra,
			};
			for (const fn of [...(listeners.get(type) ?? [])]) fn(ev);
			return ev;
		},
		append(...nodes) {
			children.push(...nodes);
		},
		replaceChildren(...nodes) {
			children.length = 0;
			children.push(...nodes);
		},
		get children() {
			return children;
		},
		get innerHTML() {
			return children.length ? '<items/>' : '';
		},
		set innerHTML(val) {
			if (val === '') children.length = 0;
		},
		classList: {
			toggle() {},
			add() {},
			remove() {},
		},
		scrollIntoView() {},
		blur() {},
		focus() {},
	};
	return el;
}

test('omnibox box: HEADERS, HINTS, completionRows, and attachOmnibox lifecycle', async () => {
	const { mod, cleanup } = await loadBox();
	const prevDoc = globalThis.document;
	try {
		globalThis.document = {
			createElement: (tag) => makeFakeElement(tag),
			activeElement: null,
		};

		// HEADERS and HINTS constants
		assert.equal(mod.HEADERS.tab, 'Open tabs');
		assert.equal(mod.HEADERS.completion, 'Search suggestions');
		assert.equal(mod.HINTS.tab, 'Switch to tab');
		assert.equal(mod.HINTS.search, 'Search');

		// completionRows
		const rows = mod.completionRows(
			['Cats', 'Dogs'],
			(q) => `https://s/?q=${q}`,
		);
		assert.equal(rows.length, 2);
		assert.equal(rows[0].kind, 'completion');
		assert.equal(rows[0].id, 'completion:cats');
		assert.equal(rows[0].url, 'https://s/?q=Cats');
		assert.equal(rows[0].fill, 'Cats');
		assert.ok(rows[0].score > rows[1].score);

		// attachOmnibox sets ARIA attributes and responds to input/ArrowDown/Enter/Escape/close/destroy
		const input = makeFakeElement('input');
		const list = makeFakeElement('div');
		const navigated = [];
		const toggles = [];
		const box = mod.attachOmnibox({
			input,
			list,
			search: 'https://search.example/?q=%s',
			local: (q) =>
				q
					? [
							{
								kind: 'url',
								id: 'u1',
								title: 'Example',
								url: 'https://example.com/',
								displayUrl: 'example.com',
								score: 0.9,
							},
						]
					: [],
			navigate: (row) => navigated.push(row),
			toggled: (open) => toggles.push(open),
		});

		assert.equal(input.getAttribute('role'), 'combobox');
		assert.equal(list.getAttribute('role'), 'listbox');
		assert.equal(input.getAttribute('aria-controls'), list.id);
		assert.equal(input.getAttribute('aria-expanded'), 'false');
		assert.equal(box.open, false);

		globalThis.document.activeElement = input;
		input.dispatch('focus');
		input.value = 'ex';
		input.dispatch('input');
		assert.equal(box.open, true);
		assert.equal(input.getAttribute('aria-expanded'), 'true');
		assert.ok(list.children.length > 0);
		assert.equal(toggles.at(-1), true);

		// ArrowDown twice moves past default search row to URL suggestion, Enter navigates
		input.dispatch('keydown', { key: 'ArrowDown' });
		input.dispatch('keydown', { key: 'ArrowDown' });
		assert.ok(input.getAttribute('aria-activedescendant'));
		input.dispatch('keydown', { key: 'Enter' });
		assert.equal(navigated.length, 1);
		assert.equal(navigated[0].url, 'https://example.com/');

		// Escape closes
		globalThis.document.activeElement = input;
		input.dispatch('focus');
		input.value = 'ex';
		input.dispatch('input');
		assert.equal(box.open, true);
		input.dispatch('keydown', { key: 'Escape' });
		assert.equal(box.open, false);
		assert.equal(input.getAttribute('aria-expanded'), 'false');

		// close() and destroy()
		box.close();
		box.destroy();
		assert.equal(box.open, false);
	} finally {
		if (prevDoc === undefined) delete globalThis.document;
		else globalThis.document = prevDoc;
		cleanup();
	}
});
