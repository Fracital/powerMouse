import {
	normalizeHeadlessBrand,
	normalizeHeadlessUA,
	userAgentIdentity,
	type UserAgentBrand,
	type UserAgentIdentity,
} from '../../userAgent';
import type Client from '../Client';
import Module from '../Module';
import ProxyModule from './Proxy';

const BRAND_KEYS = ['brands', 'fullVersionList'] as const;

const copyBrands = (brands: UserAgentBrand[]) => {
	const len = brands.length;
	const out = new Array<UserAgentBrand>(len);
	for (let i = 0; i < len; i++) {
		const item = brands[i];
		out[i] = { brand: item.brand, version: item.version };
	}
	return out;
};

const normalizeBrands = (brands: UserAgentBrand[]) => {
	const len = brands.length;
	const out = new Array<UserAgentBrand>(len);
	for (let i = 0; i < len; i++) {
		const item = brands[i];
		out[i] = {
			brand: normalizeHeadlessBrand(item.brand),
			version: item.version,
		};
	}
	return out;
};

const setIfOwn = (
	record: Record<string, unknown>,
	key: string,
	value: unknown,
) => {
	if (Reflect.getOwnPropertyDescriptor(record, key))
		Reflect.set(record, key, value);
};

/** Replace the values of a native dictionary without changing its key order. */
function identifyValues(
	values: unknown,
	identity: UserAgentIdentity,
	brands: UserAgentBrand[],
) {
	if (typeof values !== 'object' || values === null) return;
	const record = values as Record<string, unknown>;
	if (Reflect.getOwnPropertyDescriptor(record, 'brands'))
		Reflect.set(record, 'brands', copyBrands(brands));
	setIfOwn(record, 'mobile', identity.mobile);
	setIfOwn(record, 'platform', identity.uaPlatform);
	setIfOwn(record, 'architecture', identity.architecture);
	setIfOwn(record, 'bitness', identity.bitness);
	if (Reflect.getOwnPropertyDescriptor(record, 'formFactors'))
		Reflect.set(record, 'formFactors', [...identity.formFactors]);
	if (Reflect.getOwnPropertyDescriptor(record, 'fullVersionList'))
		Reflect.set(
			record,
			'fullVersionList',
			copyBrands(identity.fullVersionList),
		);
	setIfOwn(record, 'model', identity.model);
	setIfOwn(record, 'platformVersion', identity.platformVersion);
	setIfOwn(record, 'uaFullVersion', identity.fullVersion);
	setIfOwn(record, 'wow64', identity.wow64);
}

/** Replace only HeadlessChrome brand entries, keeping host OS fields intact. */
function normalizeHeadlessValues(values: unknown) {
	if (typeof values !== 'object' || values === null) return;
	const record = values as Record<string, unknown>;
	for (let i = 0; i < BRAND_KEYS.length; i++) {
		const key = BRAND_KEYS[i];
		const desc = Reflect.getOwnPropertyDescriptor(record, key);
		if (Array.isArray(desc?.value))
			Reflect.set(record, key, normalizeBrands(desc.value as UserAgentBrand[]));
	}
}

/** The configured identity on Navigator or WorkerNavigator and NavigatorUAData. */
export default class NavigatorIdentityModule extends Module<Client> {
	apply() {
		const configured = this.client.configuredUserAgent;
		const global = this.client.global;
		const rawUA = configured ? '' : (global.navigator?.userAgent ?? '');
		if (!configured && !rawUA.includes('HeadlessChrome/')) return;
		const identity = configured ? userAgentIdentity(configured) : null;
		if (identity) this.client.userAgentIdentity = identity;
		const proxy = this.client.getModule(ProxyModule)!;
		const prototype = (global.Navigator ?? global.WorkerNavigator)
			?.prototype as Record<string, any> | undefined;
		if (!prototype) return;
		const getter = (
			name: 'userAgent' | 'appVersion' | 'platform',
			resolve: (nativeValue: string) => string,
		) => {
			const descriptor = Reflect.getOwnPropertyDescriptor(prototype, name);
			if (!descriptor?.get) return;
			Reflect.defineProperty(prototype, name, {
				...descriptor,
				get: proxy.wrapFunction(descriptor.get, (target, that, args) => {
					// The native getter still checks the receiver.
					return resolve(Reflect.apply(target, that, args));
				}),
			});
		};
		if (identity) {
			getter('userAgent', () => identity.userAgent);
			getter('appVersion', () => identity.appVersion);
			getter('platform', () => identity.platform);
		} else {
			getter('userAgent', normalizeHeadlessUA);
			getter('appVersion', normalizeHeadlessUA);
		}

		const dataPrototype = (global as any).NavigatorUAData?.prototype as
			Record<string, any> | undefined;
		if (!dataPrototype) return;
		if (identity) {
			const dataGetter = (name: 'mobile' | 'platform', value: unknown) => {
				const descriptor = Reflect.getOwnPropertyDescriptor(
					dataPrototype,
					name,
				);
				if (!descriptor?.get) return;
				Reflect.defineProperty(dataPrototype, name, {
					...descriptor,
					get: proxy.wrapFunction(descriptor.get, (target, that, args) => {
						Reflect.apply(target, that, args);
						return value;
					}),
				});
			};
			dataGetter('mobile', identity.mobile);
			dataGetter('platform', identity.uaPlatform);
		}
		const brands = Reflect.getOwnPropertyDescriptor(dataPrototype, 'brands');
		if (brands?.get)
			Reflect.defineProperty(dataPrototype, 'brands', {
				...brands,
				get: proxy.wrapFunction(brands.get, (target, that, args) => {
					const nativeBrands = Reflect.apply(target, that, args);
					return identity
						? copyBrands(identity.brands)
						: normalizeBrands(nativeBrands);
				}),
			});
		const rewriteValues = (values: unknown) => {
			if (identity) identifyValues(values, identity, identity.brands);
			else normalizeHeadlessValues(values);
		};
		const high = Reflect.getOwnPropertyDescriptor(
			dataPrototype,
			'getHighEntropyValues',
		);
		if (typeof high?.value === 'function')
			Reflect.defineProperty(dataPrototype, 'getHighEntropyValues', {
				...high,
				value: proxy.wrapFunction(high.value, (target, that, args) => {
					// Native conversion, receiver checks and permissions-policy refusal
					// all happen before any configured value is returned. Keeping the
					// callback synchronous also keeps a native synchronous throw.
					const pending = Reflect.apply(target, that, args) as Promise<unknown>;
					return pending.then((values) => {
						rewriteValues(values);
						return values;
					});
				}),
			});
		const json = Reflect.getOwnPropertyDescriptor(dataPrototype, 'toJSON');
		if (typeof json?.value === 'function')
			Reflect.defineProperty(dataPrototype, 'toJSON', {
				...json,
				value: proxy.wrapFunction(json.value, (target, that, args) => {
					const values = Reflect.apply(target, that, args);
					rewriteValues(values);
					return values;
				}),
			});
	}
}
