import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleCombined() {
	const entry = `
		export { drawAccountChooser } from './src/controller/accountChooser.ts';
		export { IDENTITY_CLOSED, IDENTITY_GONE } from './src/transport/messages.ts';
	`;
	const result = await esbuild.build({
		stdin: { contents: entry, resolveDir: repoRoot, loader: 'ts' },
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`;
	return import(dataUrl);
}

function makeFakeElement(tag) {
	const el = {
		tagName: tag.toUpperCase(),
		className: '',
		textContent: '',
		type: '',
		href: '',
		target: '',
		rel: '',
		dataset: {},
		style: {},
		attrs: {},
		children: [],
		removed: false,
		listeners: new Map(),
		setAttribute(k, v) {
			this.attrs[k] = v;
		},
		append(...nodes) {
			for (const n of nodes) this.children.push(n);
		},
		addEventListener(type, cb) {
			this.listeners.set(type, [...(this.listeners.get(type) ?? []), cb]);
		},
		removeEventListener(type, cb) {
			this.listeners.set(
				type,
				(this.listeners.get(type) ?? []).filter((f) => f !== cb),
			);
		},
		emit(type, event = {}) {
			for (const cb of [...(this.listeners.get(type) ?? [])]) cb(event);
		},
		remove() {
			this.removed = true;
		},
		attachShadow(init) {
			const shadow = {
				mode: init.mode,
				children: [],
				append(...n) {
					this.children.push(...n);
				},
			};
			this._shadow = shadow;
			return shadow;
		},
	};
	return el;
}

function makeFakePort() {
	const listeners = new Map();
	return {
		started: false,
		closed: false,
		addEventListener(type, cb) {
			listeners.set(type, [...(listeners.get(type) ?? []), cb]);
		},
		removeEventListener(type, cb) {
			listeners.set(
				type,
				(listeners.get(type) ?? []).filter((f) => f !== cb),
			);
		},
		start() {
			this.started = true;
		},
		close() {
			this.closed = true;
		},
		emit(type) {
			for (const cb of [...(listeners.get(type) ?? [])]) cb({});
		},
	};
}

function withFakeDOM({ hasMount = true } = {}, fn) {
	const origDocument = globalThis.document;
	const origAdd = globalThis.addEventListener;
	const origRemove = globalThis.removeEventListener;
	const origInnerWidth = globalThis.innerWidth;

	const winListeners = new Map();
	const appended = [];
	globalThis.document = {
		createElement: makeFakeElement,
		body: hasMount ? { append: (el) => appended.push(el) } : null,
		documentElement: hasMount ? { append: (el) => appended.push(el) } : null,
	};
	globalThis.addEventListener = (type, cb) => {
		winListeners.set(type, [...(winListeners.get(type) ?? []), cb]);
	};
	globalThis.removeEventListener = (type, cb) => {
		winListeners.set(
			type,
			(winListeners.get(type) ?? []).filter((f) => f !== cb),
		);
	};
	globalThis.innerWidth = 1000;

	const emitWin = (type, event = {}) => {
		for (const cb of [...(winListeners.get(type) ?? [])]) cb(event);
	};

	return Promise.resolve()
		.then(() => fn({ appended, emitWin }))
		.finally(() => {
			globalThis.document = origDocument;
			globalThis.addEventListener = origAdd;
			globalThis.removeEventListener = origRemove;
			globalThis.innerWidth = origInnerWidth;
		});
}

test('drawAccountChooser selects account, filters unsafe links, and positions relative to frame', async () => {
	const mod = await bundleCombined();

	await withFakeDOM({}, async ({ appended }) => {
		const port = makeFakePort();
		const frame = {
			isConnected: true,
			getBoundingClientRect: () => ({ top: 40, right: 800 }),
		};
		const promise = mod.drawAccountChooser(
			frame,
			{
				site: 'app.test',
				idp: 'idp.test',
				accounts: [
					{
						name: 'Ada',
						email: 'ada@app.test',
						signUp: true,
						privacyPolicy: 'https://app.test/privacy',
						termsOfService: 'javascript:alert(1)',
					},
					{ name: 'Bob', email: 'bob@app.test', signUp: false },
				],
			},
			port,
		);

		assert.equal(port.started, true);
		const host = appended[0];
		assert.equal(host._shadow.mode, 'closed');
		const card = host._shadow.children[1];
		assert.equal(card.attrs.role, 'dialog');
		assert.equal(card.style.top, '48px');
		assert.equal(card.style.right, '208px');

		// Disclosure note includes safe privacy link and omits javascript: terms link.
		const note = card.children[3];
		const links = note.children.filter(
			(c) => typeof c === 'object' && c.tagName === 'A',
		);
		assert.equal(links.length, 1);
		assert.equal(links[0].href, 'https://app.test/privacy');
		assert.equal(links[0].target, '_blank');
		assert.equal(links[0].rel, 'noopener noreferrer');

		// Click second account button.
		card.children[2].emit('click');
		assert.equal(await promise, 1);
		assert.equal(host.removed, true);
		assert.equal(port.closed, true);
	});
});

test('drawAccountChooser resolves CLOSED on Escape/close and GONE on port message or missing mount', async () => {
	const mod = await bundleCombined();

	// Escape key -> IDENTITY_CLOSED.
	await withFakeDOM({}, async ({ appended, emitWin }) => {
		const port = makeFakePort();
		const promise = mod.drawAccountChooser(
			null,
			{ site: 'a.test', idp: 'b.test', accounts: [] },
			port,
		);
		emitWin('keydown', { key: 'Escape' });
		assert.equal(await promise, mod.IDENTITY_CLOSED);
		assert.equal(appended[0].removed, true);
	});

	// Port message -> IDENTITY_GONE.
	await withFakeDOM({}, async ({ appended }) => {
		const port = makeFakePort();
		const promise = mod.drawAccountChooser(
			null,
			{ site: 'a.test', idp: 'b.test', accounts: [] },
			port,
		);
		port.emit('message');
		assert.equal(await promise, mod.IDENTITY_GONE);
		assert.equal(appended[0].removed, true);
	});

	// Missing mount -> IDENTITY_GONE immediately.
	await withFakeDOM({ hasMount: false }, async () => {
		const port = makeFakePort();
		assert.equal(
			await mod.drawAccountChooser(
				null,
				{ site: 'a.test', idp: 'b.test', accounts: [] },
				port,
			),
			mod.IDENTITY_GONE,
		);
		assert.equal(port.closed, true);
	});
});
