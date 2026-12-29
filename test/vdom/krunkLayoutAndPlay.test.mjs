import assert from 'node:assert/strict';
import test from 'node:test';
import { MUTATION_OP, ViewportHost } from '../../dist/vdom.mjs';

function makeStyle() {
	const map = new Map();
	return {
		setProperty(name, value) {
			map.set(name, String(value));
		},
		removeProperty(name) {
			map.delete(name);
		},
		getPropertyValue(name) {
			return map.get(name) ?? '';
		},
	};
}

function makeNode(nodeType, tagName = '') {
	const attrs = new Map();
	const listeners = new Map();
	const node = {
		nodeType,
		tagName: tagName.toUpperCase(),
		parentNode: null,
		childNodes: [],
		style: makeStyle(),
		textContent: '',
		get className() {
			return attrs.get('class') ?? '';
		},
		set className(v) {
			attrs.set('class', String(v));
		},
		setAttribute(n, v) {
			attrs.set(n, String(v));
		},
		getAttribute(n) {
			return attrs.has(n) ? attrs.get(n) : null;
		},
		removeAttribute(n) {
			attrs.delete(n);
		},
		appendChild(child) {
			child.parentNode?.removeChild(child);
			child.parentNode = node;
			node.childNodes.push(child);
			return child;
		},
		insertBefore(child, ref) {
			if (!ref) return node.appendChild(child);
			child.parentNode?.removeChild(child);
			child.parentNode = node;
			node.childNodes.splice(node.childNodes.indexOf(ref), 0, child);
			return child;
		},
		removeChild(child) {
			const i = node.childNodes.indexOf(child);
			if (i !== -1) node.childNodes.splice(i, 1);
			child.parentNode = null;
			return child;
		},
		attachShadow() {
			const sr = makeNode(11, '#shadow-root');
			node._shadow = sr;
			return sr;
		},
		addEventListener(type, fn, opts) {
			const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
			const key = `${type}:${capture ? 'c' : 'b'}`;
			if (!listeners.has(key)) listeners.set(key, []);
			listeners.get(key).push(fn);
		},
		removeEventListener(type, fn, opts) {
			const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
			const key = `${type}:${capture ? 'c' : 'b'}`;
			const arr = listeners.get(key);
			if (!arr) return;
			const i = arr.indexOf(fn);
			if (i !== -1) arr.splice(i, 1);
		},
		_dispatch(type, ev, capture = true) {
			const key = `${type}:${capture ? 'c' : 'b'}`;
			for (const fn of listeners.get(key) ?? []) fn(ev);
		},
	};
	return node;
}

const hostDoc = {
	createElement: (tag) => makeNode(1, tag),
	createTextNode: (text) => {
		const n = makeNode(3);
		n.textContent = text;
		return n;
	},
};

function mount(styles, extraOpts = {}) {
	const container = makeNode(1, 'div');
	const vh = new ViewportHost(container, {
		instanceId: 'krunk-layout',
		hostDocument: hostDoc,
		scheduleFrame: (cb) => setTimeout(cb, 0),
		cancelFrame: (id) => clearTimeout(id),
		...extraOpts,
	});
	const containerEl = container._shadow.childNodes.find(
		(n) => n.tagName === 'DIV',
	);
	const rootEl = containerEl?.childNodes[0];
	const cmds = [
		{ op: MUTATION_OP.CREATE_EL, nodeId: 1, tagName: 'html' },
		{ op: MUTATION_OP.CREATE_EL, nodeId: 2, tagName: 'body' },
		{ op: MUTATION_OP.APPEND, parentId: 0, childId: 1 },
		{ op: MUTATION_OP.APPEND, parentId: 1, childId: 2 },
	];
	for (const [nodeId, name, value] of styles) {
		cmds.push({ op: MUTATION_OP.SET_STYLE, nodeId, name, value });
	}
	vh.enqueue(cmds);
	vh.flush();
	return { vh, rootEl, shadow: container._shadow };
}

test('ViewportHost: a page with no overflow rules keeps the root scrollable', () => {
	const { vh, rootEl } = mount([]);
	assert.equal(rootEl.style.getPropertyValue('overflow-x'), '');
	assert.equal(rootEl.style.getPropertyValue('overflow'), 'auto');
	vh.dispose();
});

test('ViewportHost: body overflow hidden shows no scrollbar on the root', () => {
	const { vh, rootEl } = mount([[2, 'overflow', 'hidden']]);
	assert.equal(rootEl.style.getPropertyValue('overflow-x'), 'hidden');
	assert.equal(rootEl.style.getPropertyValue('overflow-y'), 'hidden');
	vh.dispose();
});

test('ViewportHost: html overflow-x hidden hides only the horizontal bar', () => {
	const { vh, rootEl } = mount([[1, 'overflow-x', 'hidden']]);
	assert.equal(rootEl.style.getPropertyValue('overflow-x'), 'hidden');
	assert.equal(rootEl.style.getPropertyValue('overflow-y'), 'auto');
	vh.dispose();
});

test('ViewportHost: html overflow wins over body like the viewport', () => {
	const { vh, rootEl } = mount([
		[1, 'overflow', 'scroll'],
		[2, 'overflow', 'hidden'],
	]);
	assert.equal(rootEl.style.getPropertyValue('overflow-x'), 'scroll');
	assert.equal(rootEl.style.getPropertyValue('overflow-y'), 'scroll');
	vh.dispose();
});

test('ViewportHost: syncRootOverflow fast-path skips getComputedStyle on hot child frames', () => {
	const prevGcs = globalThis.getComputedStyle;
	let gcsCalls = 0;
	globalThis.getComputedStyle = (el) => {
		gcsCalls++;
		const both = el.style.getPropertyValue('overflow') || 'visible';
		return {
			overflowX: el.style.getPropertyValue('overflow-x') || both,
			overflowY: el.style.getPropertyValue('overflow-y') || both,
		};
	};
	try {
		const { vh, rootEl } = mount([[1, 'overflow-x', 'hidden']]);
		assert.equal(rootEl.style.getPropertyValue('overflow-x'), 'hidden');
		assert.ok(gcsCalls > 0);

		const afterMountCalls = gcsCalls;
		// Hot-frame HUD mutation on a child div must NOT re-trigger getComputedStyle.
		vh.enqueue([
			{ op: MUTATION_OP.CREATE_EL, nodeId: 3, tagName: 'div' },
			{ op: MUTATION_OP.APPEND, parentId: 2, childId: 3 },
			{ op: MUTATION_OP.SET_STYLE, nodeId: 3, name: 'opacity', value: '0.8' },
		]);
		vh.flush();
		assert.equal(gcsCalls, afterMountCalls);

		// Empty flush fast-path returns 0 with zero getComputedStyle calls.
		assert.equal(vh.flush(), 0);
		assert.equal(gcsCalls, afterMountCalls);

		// Updating body overflow marks dirty and re-syncs.
		vh.enqueue([
			{ op: MUTATION_OP.SET_STYLE, nodeId: 1, name: 'overflow-x', value: '' },
			{
				op: MUTATION_OP.SET_STYLE,
				nodeId: 2,
				name: 'overflow',
				value: 'hidden',
			},
		]);
		vh.flush();
		assert.ok(gcsCalls > afterMountCalls);
		assert.equal(rootEl.style.getPropertyValue('overflow-x'), 'hidden');
		assert.equal(rootEl.style.getPropertyValue('overflow-y'), 'hidden');
		vh.dispose();
	} finally {
		if (prevGcs === undefined) delete globalThis.getComputedStyle;
		else globalThis.getComputedStyle = prevGcs;
	}
});

test('ViewportHost: pendingMoveEvents accumulates movementX/movementY across coalesced frames', () => {
	const forwarded = [];
	const scheduled = [];
	const { vh, shadow } = mount([], {
		onEvent: (ev) => forwarded.push(ev),
		scheduleFrame: (cb) => {
			scheduled.push(cb);
			return scheduled.length;
		},
		cancelFrame: () => {},
	});
	const bodyEl = shadow.childNodes[0].childNodes[0].childNodes[0];

	shadow._dispatch(
		'mousemove',
		{
			target: bodyEl,
			bubbles: true,
			cancelable: true,
			clientX: 100,
			clientY: 200,
			movementX: 12,
			movementY: -4,
		},
		true,
	);
	shadow._dispatch(
		'mousemove',
		{
			target: bodyEl,
			bubbles: true,
			cancelable: true,
			clientX: 118,
			clientY: 193,
			movementX: 18,
			movementY: -7,
		},
		true,
	);
	shadow._dispatch(
		'mousemove',
		{
			target: bodyEl,
			bubbles: true,
			cancelable: true,
			clientX: 123,
			clientY: 195,
			movementX: 5,
			movementY: 2,
		},
		true,
	);

	// Flush the scheduled move frame.
	assert.equal(forwarded.length, 0);
	while (scheduled.length > 0) scheduled.shift()();

	assert.equal(forwarded.length, 1);
	assert.equal(forwarded[0].type, 'mousemove');
	assert.equal(forwarded[0].clientX, 123);
	assert.equal(forwarded[0].clientY, 195);
	assert.equal(forwarded[0].movementX, 35);
	assert.equal(forwarded[0].movementY, -9);
	vh.dispose();
});
