// Tree-shakeable entrypoint for StompRealm (TC39 ShadowRealm) and StompVM
// (node:vm-compatible contexts). Importing this module performs zero timers,
// zero workers, zero DOM writes, and zero global mutations.

export {
	initCompartmentLowererWasm,
	isCompartmentLowererWasmReady,
	lowerCompartmentScript,
	rewriteTypeofDocumentAll,
	type CompartmentLowerOptions,
	type CompartmentLowerResult,
} from './compartmentLowerer';

export {
	BytecodeEngine,
	compileToBytecode,
	deserializeEstg,
	ESTG_MAGIC,
	ESTG_VERSION,
	OP,
	serializeEstg,
	sha256Bytes,
	type AOTOptimizationStats,
	type BytecodeEngineOptions,
	type BytecodeRuntimeStats,
	type CompiledBytecodeModule,
	type ConstantValue,
	type ExecutionMode,
	type ExecutionTier,
	type FunctionBytecode,
	type UpvalueDescriptor,
} from './BytecodeEngine';

export {
	CallableMembrane,
	createHostMembraneAdapter,
	extractSafeErrorMessage,
	isBoundaryPrimitive,
	type BoundaryPrimitive,
	type BoundaryValue,
	type MembraneDebugEvent,
	type MembraneDebugHook,
	type MembraneRealmAdapter,
	type WrappedFunction,
} from './membrane';

export {
	parseCSPHeader,
	RealmEnvironment,
	VirtualCookieJar,
	VirtualLocation,
	VirtualStorage,
	type CloseableConnection,
	type CSPCheckRequest,
	type CSPViolationEvent,
	type HolyWispTransportLike,
	type NetworkEvent,
	type RealmEnvironmentOptions,
	type RealmEnvironmentStats,
	type RealmNetworkConfig,
	type StoredCookie,
	type VirtualCSPChecker,
	type VirtualCSPConfig,
} from './environment';

export {
	createRealmBackend,
	hashContent,
	StompRealm,
	type ConsoleLevel,
	type IsolationMode,
	type RealmBackend,
	type StompModuleLoader,
	type StompRealmOptions,
	type StompRealmStats,
	type StompRewriter,
	type StompRewriterContext,
} from './StompRealm';

export {
	createContext,
	disposeContext,
	getContextEnvironment,
	isContext,
	runInContext,
	runInNewContext,
	runInThisContext,
	Script,
	StompVM,
	type StompVMContext,
	type StompVMContextOptions,
	type StompVMRunOptions,
	type StompVMScriptOptions,
} from './StompVM';
