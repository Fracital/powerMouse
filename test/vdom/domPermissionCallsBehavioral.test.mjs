import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadPermissionCalls() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					permissionRequests,
					positionCall,
					notificationCall,
					userMediaCall,
				} from './src/inject/dom/modules/permissionCalls.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
		plugins: [
			{
				name: 'perm-calls-stubs',
				setup(build) {
					const stubs = [
						[/nativeErrors$/, 'nativeErrors'],
						[/Permissions$/, 'Permissions'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							nativeErrors: `export const withStack = (err) => err;`,
							Permissions: `
								export const isObject = (v) =>
									v !== null && (typeof v === 'object' || typeof v === 'function');
							`,
						};
						return { loader: 'js', contents: defs[args.path] ?? '' };
					});
				},
			},
		],
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

class FakeDOMException extends Error {
	constructor(message, name) {
		super(message);
		this.name = name;
	}
}

test('permissionRequests handles denied/granted/browser settlement, live status events, and direct()', async () => {
	const { permissionRequests } = await loadPermissionCalls();
	const remembered = new Map();
	const askLog = [];
	const events = [];
	const shown = new WeakMap();
	const ours = new WeakSet();
	const notifStatus = {};
	const pushStatus = {};
	shown.set(notifStatus, 'prompt');
	shown.set(pushStatus, 'prompt');
	const live = new Map([
		['notifications', new Set([new WeakRef(notifStatus)])],
		['push', new Set([new WeakRef(pushStatus)])],
	]);

	let nextDecision = { decision: 'denied' };
	let realPerm = 'prompt';
	const { request, direct } = permissionRequests({
		states: Promise.resolve(),
		ask: async (msg) => {
			askLog.push(msg);
			if (msg.op === 'result') return null;
			return nextDecision;
		},
		remember: (name, state) => remembered.set(name, state),
		refresh: async () => {},
		allowed: (name) => name !== 'midi',
		siteState: (name) => remembered.get(name) ?? 'prompt',
		shown,
		live,
		ours,
		EventType: class FakeEvent {
			constructor(type) {
				this.type = type;
			}
		},
		dispatch(ev) {
			events.push([this, ev.type, ours.has(ev)]);
		},
		nativeQuery: async () => ({ state: realPerm }),
		nativePermissions: {},
		nativeState() {
			return this.state;
		},
	});

	// denied updates both notifications and push live statuses
	assert.deepEqual(await request(['notifications']), {
		call: false,
		dismissed: false,
	});
	assert.equal(remembered.get('notifications'), 'denied');
	assert.equal(shown.get(notifStatus), 'denied');
	assert.equal(shown.get(pushStatus), 'denied');
	assert.equal(events.length, 2);
	assert.equal(events[0][2], true);

	// direct() is false when denied or disallowed
	assert.equal(await direct(['notifications']), false);
	assert.equal(await direct(['midi']), false);
	assert.equal(await direct(['camera']), true);

	// browser token settles to granted and posts result
	nextDecision = { decision: 'browser', token: 'tok-1' };
	const ans = await request(['camera']);
	assert.equal(ans.call, true);
	await ans.settle(true);
	assert.equal(remembered.get('camera'), 'granted');
	assert.deepEqual(askLog.at(-1), {
		op: 'result',
		name: 'camera',
		token: 'tok-1',
		state: 'granted',
	});

	// dismissed decision propagates flag
	nextDecision = { decision: 'dismissed' };
	assert.deepEqual(await request(['microphone']), {
		call: false,
		dismissed: true,
		blocked: false,
	});
	realPerm = 'denied';
	assert.equal(await direct(['microphone']), false);
});

test('positionCall and notificationCall enforce allowed/request outcomes and settle once', async () => {
	const { positionCall, notificationCall } = await loadPermissionCalls();
	const timers = [];
	const settled = [];
	class FakeGeoError {}
	let geoAllowed = false;
	let reqAnswer = { call: false, dismissed: false };

	const runPos = positionCall({
		global: {
			setTimeout(fn) {
				timers.push(fn);
			},
		},
		ErrorType: FakeGeoError,
		request: async () => reqAnswer,
		allowed: () => geoAllowed,
	});

	const geoErrs = [];
	runPos({}, [() => {}, (e) => geoErrs.push(e)], () => {
		throw new Error('should not start');
	});
	assert.equal(timers.length, 1);
	timers.shift()();
	assert.equal(geoErrs[0].code, 1);
	assert.match(geoErrs[0].message, /permissions policy/);

	geoAllowed = true;
	reqAnswer = {
		call: true,
		settle: async (g) => {
			settled.push(g);
		},
	};
	const positions = [];
	runPos({}, [(p) => positions.push(p), () => {}], (ok, fail) => {
		ok('pos1');
		ok('pos2');
		fail({ code: 1 });
	});
	await new Promise((r) => setImmediate(r));
	assert.deepEqual(positions, ['pos1', 'pos2']);
	assert.deepEqual(settled, [true]);

	// notificationCall: disallowed -> denied, dismissed -> default, granted -> callback + settle
	const notifSettled = [];
	let notifAllowed = false;
	let notifReq = { call: false, dismissed: true };
	const runNotif = notificationCall({
		request: async () => notifReq,
		allowed: () => notifAllowed,
		siteState: () => 'prompt',
		toNotification: (s) => (s === 'prompt' ? 'default' : s),
	});
	assert.equal(await runNotif(() => 'granted', null, []), 'denied');
	notifAllowed = true;
	assert.equal(await runNotif(() => 'granted', null, []), 'default');
	notifReq = {
		call: true,
		settle: async (v) => notifSettled.push(v),
	};
	let cbVal = null;
	const res = await runNotif(async () => 'granted', null, [(v) => (cbVal = v)]);
	assert.equal(res, 'granted');
	assert.equal(cbVal, 'granted');
	assert.deepEqual(notifSettled, [true]);
});

test('userMediaCall checks verdicts via elsewhere when not direct and learns ids on success', async () => {
	const { userMediaCall } = await loadPermissionCalls();
	class OverconstrainedError extends Error {
		constructor(constraint, message) {
			super(message);
			this.name = 'OverconstrainedError';
			this.constraint = constraint;
		}
	}
	const mediaDevices = {};
	let learned = 0;
	let verdictResult = {
		name: 'OverconstrainedError',
		constraint: 'deviceId',
		message: 'bad id',
	};
	let directResult = false;
	const call = userMediaCall({
		global: { DOMException: FakeDOMException, TypeError },
		mediaDevices,
		enumerate: async () => [{ kind: 'videoinput' }, { kind: 'audioinput' }],
		kindOf() {
			return this.kind;
		},
		Overconstrained: OverconstrainedError,
		isArray: Array.isArray,
		request: async () => ({ call: true, settle: async () => {} }),
		allowed: () => true,
		browserRefuses: () => false,
		direct: async () => directResult,
		verdict: async () => verdictResult,
		deviceIds: {
			incoming: async (c) => c,
			learn: async () => {
				learned++;
			},
			elsewhere: () => (c) => (c === 'deviceId' ? 'groupId' : c),
		},
	});

	await assert.rejects(
		() =>
			call(() => 'stream', mediaDevices, [
				{ video: { groupId: { exact: 'g1' } } },
			]),
		{
			name: 'OverconstrainedError',
			constraint: 'groupId',
			message: 'bad id',
		},
	);

	// direct path succeeds and learns device ids
	directResult = true;
	verdictResult = null;
	assert.equal(
		await call(async () => 'stream-ok', mediaDevices, [{ video: true }]),
		'stream-ok',
	);
	assert.equal(learned, 1);
});
