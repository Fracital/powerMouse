// Spec-faithful virtual Event subclasses matching MDN BCD member lists.
// Pure TypeScript, zero side effects on import, strict isolation.

import {
	VirtualElement,
	VirtualEvent,
	VirtualEventTarget,
	type VirtualEventInit,
} from './VirtualDOM';

function readNum(v: unknown, fallback = 0): number {
	return v !== undefined ? Number(v) : fallback;
}

function readInt(v: unknown, fallback = 0): number {
	if (v === undefined) return fallback;
	const n = Number(v);
	return Number.isFinite(n) ? Math.trunc(n) || 0 : 0;
}

function readUint(v: unknown, fallback = 0): number {
	return v !== undefined ? Number(v) >>> 0 : fallback;
}

function readUint64(v: unknown, fallback = 0): number {
	if (v === undefined) return fallback;
	const n = Number(v);
	if (!Number.isFinite(n) || n === 0) return 0;
	const t = Math.trunc(n);
	if (t === 0) return 0;
	if (t > 0 && t < 0x10000000000000000) return t;
	return Number(BigInt.asUintN(64, BigInt(t)));
}

function readUshort(v: unknown, fallback = 0): number {
	return v !== undefined ? Number(v) & 0xffff : fallback;
}

function readShort(v: unknown, fallback = 0): number {
	return v !== undefined ? ((Number(v) & 0xffff) << 16) >> 16 : fallback;
}

function readStr(v: unknown, fallback = ''): string {
	return v !== undefined ? String(v) : fallback;
}

function readNullableStr(v: unknown): string | null {
	return v !== undefined && v !== null ? String(v) : null;
}

function readSlice<T>(v: readonly T[] | undefined): T[] {
	return v ? v.slice() : [];
}

// ---------------------------------------------------------------------------
// Modifier state helper (shared by MouseEvent and KeyboardEvent)
// ---------------------------------------------------------------------------

export interface VirtualEventModifierInit extends VirtualUIEventInit {
	ctrlKey?: boolean;
	shiftKey?: boolean;
	altKey?: boolean;
	metaKey?: boolean;
	modifierAltGraph?: boolean;
	modifierCapsLock?: boolean;
	modifierFn?: boolean;
	modifierFnLock?: boolean;
	modifierHyper?: boolean;
	modifierNumLock?: boolean;
	modifierScrollLock?: boolean;
	modifierSuper?: boolean;
	modifierSymbol?: boolean;
	modifierSymbolLock?: boolean;
}

const EMPTY_MODIFIER_SET = new Set<string>();

function buildModifierSet(
	init: VirtualEventModifierInit,
	ctrlKey = Boolean(init.ctrlKey),
	shiftKey = Boolean(init.shiftKey),
	altKey = Boolean(init.altKey),
	metaKey = Boolean(init.metaKey),
): Set<string> {
	if (
		!ctrlKey &&
		!shiftKey &&
		!altKey &&
		!metaKey &&
		!init.modifierAltGraph &&
		!init.modifierCapsLock &&
		!init.modifierFn &&
		!init.modifierFnLock &&
		!init.modifierHyper &&
		!init.modifierNumLock &&
		!init.modifierScrollLock &&
		!init.modifierSuper &&
		!init.modifierSymbol &&
		!init.modifierSymbolLock
	) {
		return EMPTY_MODIFIER_SET;
	}
	const set = new Set<string>();
	if (ctrlKey) set.add('Control');
	if (shiftKey) set.add('Shift');
	if (altKey) set.add('Alt');
	if (metaKey) set.add('Meta');
	if (init.modifierAltGraph) set.add('AltGraph');
	if (init.modifierCapsLock) set.add('CapsLock');
	if (init.modifierFn) set.add('Fn');
	if (init.modifierFnLock) set.add('FnLock');
	if (init.modifierHyper) set.add('Hyper');
	if (init.modifierNumLock) set.add('NumLock');
	if (init.modifierScrollLock) set.add('ScrollLock');
	if (init.modifierSuper) set.add('Super');
	if (init.modifierSymbol) set.add('Symbol');
	if (init.modifierSymbolLock) set.add('SymbolLock');
	return set;
}

// ---------------------------------------------------------------------------
// VirtualUIEvent
// ---------------------------------------------------------------------------

function toWebIdlInt(value: unknown): number {
	const n = Number(value);
	return Number.isFinite(n) ? Math.trunc(n) : 0;
}

export interface VirtualUIEventInit extends VirtualEventInit {
	view?: unknown | null;
	detail?: number;
	which?: number;
}

export class VirtualUIEvent extends VirtualEvent {
	get [Symbol.toStringTag](): string {
		return 'UIEvent';
	}
	private _view: unknown | null;
	private _detail: number;
	protected _which: number;

	constructor(type: string, init: VirtualUIEventInit | null = {}) {
		const opts = init ?? {};
		super(type, opts);
		this._view = opts.view ?? null;
		this._detail = readInt(opts.detail);
		this._which = readUint(opts.which);
	}

	get view(): unknown | null {
		return this._view;
	}

	get detail(): number {
		return this._detail;
	}

	get which(): number {
		return this._which;
	}

	initUIEvent(
		type: string,
		bubbles = false,
		cancelable = false,
		view: unknown | null = null,
		detail = 0,
	): void {
		if (this._eventPhase !== 0) return;
		this.initEvent(type, bubbles, cancelable);
		this._view = view ?? null;
		this._detail = toWebIdlInt(detail);
	}
}

// ---------------------------------------------------------------------------
// VirtualMouseEvent
// ---------------------------------------------------------------------------

export interface VirtualMouseEventInit extends VirtualEventModifierInit {
	screenX?: number;
	screenY?: number;
	clientX?: number;
	clientY?: number;
	pageX?: number;
	pageY?: number;
	offsetX?: number;
	offsetY?: number;
	layerX?: number;
	layerY?: number;
	movementX?: number;
	movementY?: number;
	button?: number;
	buttons?: number;
	relatedTarget?: VirtualEventTarget | null;
}

export class VirtualMouseEvent extends VirtualUIEvent {
	get [Symbol.toStringTag](): string {
		return 'MouseEvent';
	}
	private _screenX: number;
	private _screenY: number;
	private _clientX: number;
	private _clientY: number;
	private _pageX: number;
	private _pageY: number;
	private _offsetX: number;
	private _offsetY: number;
	private _layerX: number;
	private _layerY: number;
	private _movementX: number;
	private _movementY: number;
	private _ctrlKey: boolean;
	private _shiftKey: boolean;
	private _altKey: boolean;
	private _metaKey: boolean;
	private _button: number;
	private _buttons: number;
	private _relatedTarget: VirtualEventTarget | null;
	private _modifiers: Set<string>;

	constructor(type: string, init: VirtualMouseEventInit | null = {}) {
		const opts = init ?? {};
		super(type, opts);
		this._screenX = readNum(opts.screenX);
		this._screenY = readNum(opts.screenY);
		this._clientX = readNum(opts.clientX);
		this._clientY = readNum(opts.clientY);
		this._pageX = readNum(opts.pageX, this._clientX);
		this._pageY = readNum(opts.pageY, this._clientY);
		this._offsetX = readNum(opts.offsetX, this._clientX);
		this._offsetY = readNum(opts.offsetY, this._clientY);
		this._layerX = readNum(opts.layerX, this._clientX);
		this._layerY = readNum(opts.layerY, this._clientY);
		this._movementX = readNum(opts.movementX);
		this._movementY = readNum(opts.movementY);
		this._ctrlKey = Boolean(opts.ctrlKey);
		this._shiftKey = Boolean(opts.shiftKey);
		this._altKey = Boolean(opts.altKey);
		this._metaKey = Boolean(opts.metaKey);
		this._button = readShort(opts.button);
		this._buttons = readUshort(opts.buttons);
		this._relatedTarget = opts.relatedTarget ?? null;
		this._modifiers = buildModifierSet(
			opts,
			this._ctrlKey,
			this._shiftKey,
			this._altKey,
			this._metaKey,
		);
	}

	get screenX(): number {
		return this._screenX;
	}

	get screenY(): number {
		return this._screenY;
	}

	get clientX(): number {
		return this._clientX;
	}

	get clientY(): number {
		return this._clientY;
	}

	get x(): number {
		return this._clientX;
	}

	get y(): number {
		return this._clientY;
	}

	get pageX(): number {
		return this._pageX;
	}

	get pageY(): number {
		return this._pageY;
	}

	get offsetX(): number {
		return this._offsetX;
	}

	get offsetY(): number {
		return this._offsetY;
	}

	get layerX(): number {
		return this._layerX;
	}

	get layerY(): number {
		return this._layerY;
	}

	get movementX(): number {
		return this._movementX;
	}

	get movementY(): number {
		return this._movementY;
	}

	get mozMovementX(): number {
		return this._movementX;
	}

	get mozMovementY(): number {
		return this._movementY;
	}

	get webkitMovementX(): number {
		return this._movementX;
	}

	get webkitMovementY(): number {
		return this._movementY;
	}

	get ctrlKey(): boolean {
		return this._ctrlKey;
	}

	get shiftKey(): boolean {
		return this._shiftKey;
	}

	get altKey(): boolean {
		return this._altKey;
	}

	get metaKey(): boolean {
		return this._metaKey;
	}

	get button(): number {
		return this._button;
	}

	get buttons(): number {
		return this._buttons;
	}

	get relatedTarget(): VirtualEventTarget | null {
		return this._relatedTarget;
	}

	getModifierState(keyArg: string): boolean {
		return this._modifiers.has(String(keyArg));
	}

	initMouseEvent(
		type: string,
		bubbles = false,
		cancelable = false,
		view: unknown | null = null,
		detail = 0,
		screenX = 0,
		screenY = 0,
		clientX = 0,
		clientY = 0,
		ctrlKey = false,
		altKey = false,
		shiftKey = false,
		metaKey = false,
		button = 0,
		relatedTarget: VirtualEventTarget | null = null,
	): void {
		if (this._eventPhase !== 0) return;
		this.initUIEvent(type, bubbles, cancelable, view, detail);
		this._screenX = Number(screenX);
		this._screenY = Number(screenY);
		this._clientX = Number(clientX);
		this._clientY = Number(clientY);
		this._pageX = this._clientX;
		this._pageY = this._clientY;
		this._offsetX = this._clientX;
		this._offsetY = this._clientY;
		this._layerX = this._clientX;
		this._layerY = this._clientY;
		this._ctrlKey = Boolean(ctrlKey);
		this._altKey = Boolean(altKey);
		this._shiftKey = Boolean(shiftKey);
		this._metaKey = Boolean(metaKey);
		this._button = readShort(button);
		this._relatedTarget = relatedTarget ?? null;
		this._modifiers = buildModifierSet({
			ctrlKey: this._ctrlKey,
			altKey: this._altKey,
			shiftKey: this._shiftKey,
			metaKey: this._metaKey,
		});
	}
}

// ---------------------------------------------------------------------------
// VirtualKeyboardEvent
// ---------------------------------------------------------------------------

export interface VirtualKeyboardEventInit extends VirtualEventModifierInit {
	key?: string;
	code?: string;
	location?: number;
	repeat?: boolean;
	isComposing?: boolean;
	charCode?: number;
	keyCode?: number;
	keyIdentifier?: string;
}

export class VirtualKeyboardEvent extends VirtualUIEvent {
	get [Symbol.toStringTag](): string {
		return 'KeyboardEvent';
	}
	static readonly DOM_KEY_LOCATION_STANDARD = 0;
	static readonly DOM_KEY_LOCATION_LEFT = 1;
	static readonly DOM_KEY_LOCATION_RIGHT = 2;
	static readonly DOM_KEY_LOCATION_NUMPAD = 3;

	readonly DOM_KEY_LOCATION_STANDARD = 0;
	readonly DOM_KEY_LOCATION_LEFT = 1;
	readonly DOM_KEY_LOCATION_RIGHT = 2;
	readonly DOM_KEY_LOCATION_NUMPAD = 3;

	private _key: string;
	private _code: string;
	private _location: number;
	private _ctrlKey: boolean;
	private _shiftKey: boolean;
	private _altKey: boolean;
	private _metaKey: boolean;
	private _repeat: boolean;
	private _isComposing: boolean;
	private _charCode: number;
	private _keyCode: number;
	private _keyIdentifier: string;
	private _modifiers: Set<string>;

	constructor(type: string, init: VirtualKeyboardEventInit | null = {}) {
		const opts = init ?? {};
		super(type, opts);
		this._key = readStr(opts.key);
		this._code = readStr(opts.code);
		this._location = readUint(opts.location);
		this._ctrlKey = Boolean(opts.ctrlKey);
		this._shiftKey = Boolean(opts.shiftKey);
		this._altKey = Boolean(opts.altKey);
		this._metaKey = Boolean(opts.metaKey);
		this._repeat = Boolean(opts.repeat);
		this._isComposing = Boolean(opts.isComposing);
		this._charCode = readUint(opts.charCode);
		this._keyCode = readUint(opts.keyCode);
		if (opts.which === undefined && (this._keyCode || this._charCode)) {
			this._which = this._keyCode || this._charCode;
		}
		this._keyIdentifier = readStr(opts.keyIdentifier);
		this._modifiers = buildModifierSet(
			opts,
			this._ctrlKey,
			this._shiftKey,
			this._altKey,
			this._metaKey,
		);
	}

	get key(): string {
		return this._key;
	}

	get code(): string {
		return this._code;
	}

	get location(): number {
		return this._location;
	}

	get ctrlKey(): boolean {
		return this._ctrlKey;
	}

	get shiftKey(): boolean {
		return this._shiftKey;
	}

	get altKey(): boolean {
		return this._altKey;
	}

	get metaKey(): boolean {
		return this._metaKey;
	}

	get repeat(): boolean {
		return this._repeat;
	}

	get isComposing(): boolean {
		return this._isComposing;
	}

	get charCode(): number {
		return this._charCode;
	}

	get keyCode(): number {
		return this._keyCode;
	}

	get keyIdentifier(): string {
		return this._keyIdentifier;
	}

	getModifierState(keyArg: string): boolean {
		return this._modifiers.has(String(keyArg));
	}

	initKeyboardEvent(
		type: string,
		bubbles = false,
		cancelable = false,
		view: unknown | null = null,
		key = '',
		location = 0,
		ctrlKey = false,
		altKey = false,
		shiftKey = false,
		metaKey = false,
	): void {
		if (this._eventPhase !== 0) return;
		this.initUIEvent(type, bubbles, cancelable, view, 0);
		this._key = String(key);
		this._location = readUint(location);
		this._ctrlKey = Boolean(ctrlKey);
		this._altKey = Boolean(altKey);
		this._shiftKey = Boolean(shiftKey);
		this._metaKey = Boolean(metaKey);
		this._modifiers = buildModifierSet({
			ctrlKey: this._ctrlKey,
			altKey: this._altKey,
			shiftKey: this._shiftKey,
			metaKey: this._metaKey,
		});
	}
}

// ---------------------------------------------------------------------------
// VirtualInputEvent
// ---------------------------------------------------------------------------

export interface VirtualInputEventInit extends VirtualUIEventInit {
	data?: string | null;
	isComposing?: boolean;
	inputType?: string;
	dataTransfer?: unknown | null;
	targetRanges?: readonly unknown[];
}

export class VirtualInputEvent extends VirtualUIEvent {
	get [Symbol.toStringTag](): string {
		return 'InputEvent';
	}
	readonly data: string | null;
	readonly isComposing: boolean;
	readonly inputType: string;
	readonly dataTransfer: unknown | null;
	private readonly _targetRanges: readonly unknown[];

	constructor(type: string, init: VirtualInputEventInit | null = {}) {
		const opts = init ?? {};
		super(type, opts);
		this.data = readNullableStr(opts.data);
		this.isComposing = Boolean(opts.isComposing);
		this.inputType = readStr(opts.inputType);
		this.dataTransfer = opts.dataTransfer ?? null;
		this._targetRanges = readSlice(opts.targetRanges);
	}

	getTargetRanges(): unknown[] {
		return this._targetRanges.slice();
	}
}

// ---------------------------------------------------------------------------
// VirtualFocusEvent
// ---------------------------------------------------------------------------

export interface VirtualFocusEventInit extends VirtualUIEventInit {
	relatedTarget?: VirtualEventTarget | null;
}

export class VirtualFocusEvent extends VirtualUIEvent {
	get [Symbol.toStringTag](): string {
		return 'FocusEvent';
	}
	readonly relatedTarget: VirtualEventTarget | null;

	constructor(type: string, init: VirtualFocusEventInit | null = {}) {
		const opts = init ?? {};
		super(type, opts);
		this.relatedTarget = opts.relatedTarget ?? null;
	}
}

// ---------------------------------------------------------------------------
// VirtualPointerEvent
// ---------------------------------------------------------------------------

export interface VirtualPointerEventInit extends VirtualMouseEventInit {
	pointerId?: number;
	width?: number;
	height?: number;
	pressure?: number;
	tangentialPressure?: number;
	tiltX?: number;
	tiltY?: number;
	twist?: number;
	altitudeAngle?: number;
	azimuthAngle?: number;
	pointerType?: string;
	isPrimary?: boolean;
	persistentDeviceId?: number;
	coalescedEvents?: readonly VirtualPointerEvent[];
	predictedEvents?: readonly VirtualPointerEvent[];
}

export class VirtualPointerEvent extends VirtualMouseEvent {
	get [Symbol.toStringTag](): string {
		return 'PointerEvent';
	}
	readonly pointerId: number;
	readonly width: number;
	readonly height: number;
	readonly pressure: number;
	readonly tangentialPressure: number;
	readonly tiltX: number;
	readonly tiltY: number;
	readonly twist: number;
	readonly altitudeAngle: number;
	readonly azimuthAngle: number;
	readonly pointerType: string;
	readonly isPrimary: boolean;
	readonly persistentDeviceId: number;
	private readonly _coalescedEvents: readonly VirtualPointerEvent[];
	private readonly _predictedEvents: readonly VirtualPointerEvent[];

	constructor(type: string, init: VirtualPointerEventInit | null = {}) {
		const opts = init ?? {};
		super(type, opts);
		this.pointerId = readInt(opts.pointerId);
		this.width = readNum(opts.width, 1);
		this.height = readNum(opts.height, 1);
		this.pressure = readNum(opts.pressure);
		this.tangentialPressure = readNum(opts.tangentialPressure);
		this.tiltX = readInt(opts.tiltX);
		this.tiltY = readInt(opts.tiltY);
		this.twist = readUshort(opts.twist);
		this.altitudeAngle = readNum(opts.altitudeAngle, Math.PI / 2);
		this.azimuthAngle = readNum(opts.azimuthAngle);
		this.pointerType = readStr(opts.pointerType);
		this.isPrimary = Boolean(opts.isPrimary);
		this.persistentDeviceId = readInt(opts.persistentDeviceId);
		this._coalescedEvents = readSlice(opts.coalescedEvents);
		this._predictedEvents = readSlice(opts.predictedEvents);
	}

	getCoalescedEvents(): VirtualPointerEvent[] {
		if (this._coalescedEvents.length > 0) {
			return this._coalescedEvents.slice();
		}
		if (this.type === 'pointerrawupdate' || this.type === 'pointermove') {
			return [this];
		}
		return [];
	}

	getPredictedEvents(): VirtualPointerEvent[] {
		return this._predictedEvents.slice();
	}
}

// ---------------------------------------------------------------------------
// VirtualWheelEvent
// ---------------------------------------------------------------------------

export interface VirtualWheelEventInit extends VirtualMouseEventInit {
	deltaX?: number;
	deltaY?: number;
	deltaZ?: number;
	deltaMode?: number;
}

export class VirtualWheelEvent extends VirtualMouseEvent {
	get [Symbol.toStringTag](): string {
		return 'WheelEvent';
	}
	static readonly DOM_DELTA_PIXEL = 0;
	static readonly DOM_DELTA_LINE = 1;
	static readonly DOM_DELTA_PAGE = 2;

	readonly DOM_DELTA_PIXEL = 0;
	readonly DOM_DELTA_LINE = 1;
	readonly DOM_DELTA_PAGE = 2;

	readonly deltaX: number;
	readonly deltaY: number;
	readonly deltaZ: number;
	readonly deltaMode: number;
	readonly wheelDelta: number;
	readonly wheelDeltaX: number;
	readonly wheelDeltaY: number;

	constructor(type: string, init: VirtualWheelEventInit | null = {}) {
		const opts = init ?? {};
		super(type, opts);
		this.deltaX = readNum(opts.deltaX);
		this.deltaY = readNum(opts.deltaY);
		this.deltaZ = readNum(opts.deltaZ);
		this.deltaMode = readUint(opts.deltaMode);
		this.wheelDeltaX = this.deltaX === 0 ? 0 : Math.trunc(-this.deltaX * 3);
		this.wheelDeltaY = this.deltaY === 0 ? 0 : Math.trunc(-this.deltaY * 3);
		this.wheelDelta =
			this.wheelDeltaY !== 0 ? this.wheelDeltaY : this.wheelDeltaX;
	}
}

// ---------------------------------------------------------------------------
// VirtualMessageEvent
// ---------------------------------------------------------------------------

export interface VirtualMessageEventInit<T = unknown> extends VirtualEventInit {
	data?: T;
	origin?: string;
	lastEventId?: string;
	source?: unknown | null;
	ports?: readonly unknown[];
	userActivation?: unknown | null;
}

export class VirtualMessageEvent<T = unknown> extends VirtualEvent {
	get [Symbol.toStringTag](): string {
		return 'MessageEvent';
	}
	private _data: T;
	private _origin: string;
	private _lastEventId: string;
	private _source: unknown | null;
	private _ports: readonly unknown[];
	readonly userActivation: unknown | null;

	constructor(type: string, init: VirtualMessageEventInit<T> | null = {}) {
		const opts = init ?? {};
		super(type, opts);
		this._data = (opts.data ?? null) as T;
		this._origin = readStr(opts.origin);
		this._lastEventId = readStr(opts.lastEventId);
		this._source = opts.source ?? null;
		this._ports = Object.freeze(readSlice(opts.ports));
		this.userActivation = opts.userActivation ?? null;
	}

	get data(): T {
		return this._data;
	}

	get origin(): string {
		return this._origin;
	}

	get lastEventId(): string {
		return this._lastEventId;
	}

	get source(): unknown | null {
		return this._source;
	}

	get ports(): readonly unknown[] {
		return this._ports;
	}

	initMessageEvent(
		type: string,
		bubbles = false,
		cancelable = false,
		data: T = null as T,
		origin = '',
		lastEventId = '',
		source: unknown | null = null,
		ports: readonly unknown[] = [],
	): void {
		if (this._eventPhase !== 0) return;
		this.initEvent(type, bubbles, cancelable);
		this._data = data;
		this._origin = String(origin);
		this._lastEventId = String(lastEventId);
		this._source = source ?? null;
		this._ports = Object.freeze(ports.slice());
	}
}

// ---------------------------------------------------------------------------
// VirtualErrorEvent
// ---------------------------------------------------------------------------

export interface VirtualErrorEventInit extends VirtualEventInit {
	message?: string;
	filename?: string;
	lineno?: number;
	colno?: number;
	error?: unknown;
}

export class VirtualErrorEvent extends VirtualEvent {
	get [Symbol.toStringTag](): string {
		return 'ErrorEvent';
	}
	readonly message: string;
	readonly filename: string;
	readonly lineno: number;
	readonly colno: number;
	readonly error: unknown;

	constructor(type: string, init: VirtualErrorEventInit | null = {}) {
		const opts = init ?? {};
		super(type, opts);
		this.message = readStr(opts.message);
		this.filename = readStr(opts.filename);
		this.lineno = readUint(opts.lineno);
		this.colno = readUint(opts.colno);
		this.error = opts.error ?? null;
	}
}

// ---------------------------------------------------------------------------
// VirtualPromiseRejectionEvent
// ---------------------------------------------------------------------------

export interface VirtualPromiseRejectionEventInit extends VirtualEventInit {
	promise: Promise<unknown>;
	reason?: unknown;
}

export class VirtualPromiseRejectionEvent extends VirtualEvent {
	get [Symbol.toStringTag](): string {
		return 'PromiseRejectionEvent';
	}
	readonly promise: Promise<unknown>;
	readonly reason: unknown;

	constructor(type: string, init: VirtualPromiseRejectionEventInit) {
		const promise = init?.promise;
		if (!promise) {
			throw new TypeError(
				"Failed to construct 'PromiseRejectionEvent': member 'promise' is required.",
			);
		}
		super(type, init);
		this.promise = promise;
		this.reason = init.reason;
	}
}

// ---------------------------------------------------------------------------
// VirtualCloseEvent
// ---------------------------------------------------------------------------

export interface VirtualCloseEventInit extends VirtualEventInit {
	wasClean?: boolean;
	code?: number;
	reason?: string;
}

export class VirtualCloseEvent extends VirtualEvent {
	get [Symbol.toStringTag](): string {
		return 'CloseEvent';
	}
	readonly wasClean: boolean;
	readonly code: number;
	readonly reason: string;

	constructor(type: string, init: VirtualCloseEventInit | null = {}) {
		const opts = init ?? {};
		super(type, opts);
		this.wasClean = Boolean(opts.wasClean);
		this.code = readUshort(opts.code);
		this.reason = readStr(opts.reason);
	}
}

// ---------------------------------------------------------------------------
// VirtualProgressEvent
// ---------------------------------------------------------------------------

export interface VirtualProgressEventInit extends VirtualEventInit {
	lengthComputable?: boolean;
	loaded?: number;
	total?: number;
}

export class VirtualProgressEvent extends VirtualEvent {
	get [Symbol.toStringTag](): string {
		return 'ProgressEvent';
	}
	readonly lengthComputable: boolean;
	readonly loaded: number;
	readonly total: number;

	constructor(type: string, init: VirtualProgressEventInit | null = {}) {
		const opts = init ?? {};
		super(type, opts);
		this.lengthComputable = Boolean(opts.lengthComputable);
		this.loaded = readUint64(opts.loaded);
		this.total = readUint64(opts.total);
	}
}

// ---------------------------------------------------------------------------
// VirtualStorageEvent
// ---------------------------------------------------------------------------

export interface VirtualStorageEventInit extends VirtualEventInit {
	key?: string | null;
	oldValue?: string | null;
	newValue?: string | null;
	url?: string;
	storageArea?: unknown | null;
}

export class VirtualStorageEvent extends VirtualEvent {
	get [Symbol.toStringTag](): string {
		return 'StorageEvent';
	}
	private _key: string | null;
	private _oldValue: string | null;
	private _newValue: string | null;
	private _url: string;
	private _storageArea: unknown | null;

	constructor(type: string, init: VirtualStorageEventInit | null = {}) {
		const opts = init ?? {};
		super(type, opts);
		this._key = readNullableStr(opts.key);
		this._oldValue = readNullableStr(opts.oldValue);
		this._newValue = readNullableStr(opts.newValue);
		this._url = readStr(opts.url);
		this._storageArea = opts.storageArea ?? null;
	}

	get key(): string | null {
		return this._key;
	}

	get oldValue(): string | null {
		return this._oldValue;
	}

	get newValue(): string | null {
		return this._newValue;
	}

	get url(): string {
		return this._url;
	}

	get storageArea(): unknown | null {
		return this._storageArea;
	}

	initStorageEvent(
		type: string,
		bubbles = false,
		cancelable = false,
		key: string | null = null,
		oldValue: string | null = null,
		newValue: string | null = null,
		url = '',
		storageArea: unknown | null = null,
	): void {
		if (this._eventPhase !== 0) return;
		this.initEvent(type, bubbles, cancelable);
		this._key = key !== null ? String(key) : null;
		this._oldValue = oldValue !== null ? String(oldValue) : null;
		this._newValue = newValue !== null ? String(newValue) : null;
		this._url = String(url);
		this._storageArea = storageArea ?? null;
	}
}

// ---------------------------------------------------------------------------
// VirtualHashChangeEvent
// ---------------------------------------------------------------------------

export interface VirtualHashChangeEventInit extends VirtualEventInit {
	oldURL?: string;
	newURL?: string;
}

export class VirtualHashChangeEvent extends VirtualEvent {
	get [Symbol.toStringTag](): string {
		return 'HashChangeEvent';
	}
	readonly oldURL: string;
	readonly newURL: string;

	constructor(type: string, init: VirtualHashChangeEventInit | null = {}) {
		const opts = init ?? {};
		super(type, opts);
		this.oldURL = readStr(opts.oldURL);
		this.newURL = readStr(opts.newURL);
	}
}

// ---------------------------------------------------------------------------
// VirtualPopStateEvent
// ---------------------------------------------------------------------------

export interface VirtualPopStateEventInit extends VirtualEventInit {
	state?: unknown;
	hasUAVisualTransition?: boolean;
}

export class VirtualPopStateEvent extends VirtualEvent {
	get [Symbol.toStringTag](): string {
		return 'PopStateEvent';
	}
	readonly state: unknown;
	readonly hasUAVisualTransition: boolean;

	constructor(type: string, init: VirtualPopStateEventInit | null = {}) {
		const opts = init ?? {};
		super(type, opts);
		this.state = opts.state ?? null;
		this.hasUAVisualTransition = Boolean(opts.hasUAVisualTransition);
	}
}

// ---------------------------------------------------------------------------
// VirtualSubmitEvent
// ---------------------------------------------------------------------------

export interface VirtualSubmitEventInit extends VirtualEventInit {
	submitter?: VirtualElement | null;
}

export class VirtualSubmitEvent extends VirtualEvent {
	get [Symbol.toStringTag](): string {
		return 'SubmitEvent';
	}
	readonly submitter: VirtualElement | null;

	constructor(type: string, init: VirtualSubmitEventInit | null = {}) {
		const opts = init ?? {};
		super(type, opts);
		this.submitter = opts.submitter ?? null;
	}
}
