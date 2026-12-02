/** Public contract for built-in, reviewed platform integrations. No vendor imports here. */
export type AuthMode = 'cookie' | 'token' | 'oauth';

/** Profile-level remote write posture. Defaults to 'readonly' when omitted. */
export type WriteMode = 'readonly' | 'draft' | 'standard';

/** Capability tier required to invoke a reviewed write tool. */
export type WriteTier = 'draft' | 'submit' | 'communicate';

export type WriteCategory = 'upload' | 'draft' | 'submit' | 'reply';

export interface WriteToolDefinition {
  /** Exact upstream MCP tool name. Never use prefixes or wildcards. */
  name: string;
  /** Minimum permission tier required: 'draft' (private/reversible) or 'submit' / 'communicate'. */
  tier: WriteTier;
  category: WriteCategory;
  reversible: boolean;
  /** Require explicit confirmation (--confirm / confirm: true). Mandatory for submit/communicate tiers. */
  requiresConfirm: boolean;
  description: string;
}

export interface CliDownloadRequest {
  target: string;
  directory: string;
  course?: string;
  sourceFile?: string;
  filename?: string;
  onConflict: 'rename' | 'error';
  maxBytes?: number;
  extraArgs?: Record<string, unknown>;
}

export interface DownloadCapability {
  /** Exact tool name in localFileTools used by `lms download` / `lms_download_file`. */
  tool: string;
  note: string;
  /** Optional heuristic to auto-select this platform when `--platform` is omitted on CLI. */
  matchesCliInput?: (input: CliDownloadRequest) => boolean;
  /** Map unified CLI download flags to this platform's exact upstream tool arguments. */
  buildCliArgs: (input: CliDownloadRequest) => Record<string, unknown>;
  /** Additional Zod schema fields merged into MCP `lms_download_file`. */
  mcpFields?: Readonly<Record<string, unknown>>;
  /** Optional heuristic to auto-select this platform in MCP `lms_download_file` when `platform` is omitted. */
  matchesMcpInput?: (input: Record<string, unknown>) => boolean;
  /** Map MCP `lms_download_file` arguments to this platform's exact upstream tool arguments. */
  buildMcpArgs: (input: Record<string, unknown>) => Record<string, unknown>;
}

export interface CliUploadRequest {
  filePath: string;
  course?: string;
  assignment?: string;
  folder?: string;
  itemid?: string;
  filename?: string;
  extraArgs?: Record<string, unknown>;
}

export interface CliSubmitRequest {
  course?: string;
  assignment: string;
  filePaths: string[];
  fileIds: number[];
  draftItemId?: string;
  text?: string;
  url?: string;
  comment?: string;
  draft: boolean;
  allowResubmit: boolean;
  extraArgs?: Record<string, unknown>;
}

export interface CliReplyRequest {
  course?: string;
  topic?: string;
  entry?: string;
  post?: string;
  subject?: string;
  message: string;
  extraArgs?: Record<string, unknown>;
}

export interface ResolvedWriteAction {
  /** Exact reviewed write tool name declared in this platform's `writeTools`. */
  tool: string;
  args: Record<string, unknown>;
}

export interface WriteActionsCapability {
  upload?: (input: CliUploadRequest) => ResolvedWriteAction;
  submit?: (input: CliSubmitRequest) => ResolvedWriteAction;
  reply?: (input: CliReplyRequest) => ResolvedWriteAction;
}

export interface DirectoryMatch {
  id: string;
  name: string;
  url: string;
  timezone?: string;
  region?: string;
  authHint?: string;
}

export interface DiscoveryCapability {
  mode: 'online-directory' | 'preset-and-manual';
  sourceId: string;
  note: string;
  unavailableMessage?: string;
  /**
   * Optional unauthenticated public school directory lookup.
   * Must never send user credentials, follow unsafe redirects, or exceed bounded response sizes.
   */
  searchOnline?: (query: string, fetcher: typeof fetch) => Promise<DirectoryMatch[]>;
}

export interface UrlHeuristicMatch {
  baseUrl: string;
  confidence: 'high' | 'medium';
  reason: string;
}

export interface DetectResponseContext {
  status: number;
  ok: boolean;
  cookies: string;
  location: string;
  headers: Headers;
  body: string;
  origin: string;
  candidateBase: string;
}

export interface ResponseSignalMatch {
  reason: string;
  baseUrl?: string;
}

export interface PublicProbeSpec {
  /** Relative public path starting with '/' (never '//'). */
  path: string;
  /** When true, resolve relative to candidateBase (for subpath deployments) instead of origin. */
  relativeToBase?: boolean;
  match: (ctx: DetectResponseContext) => ResponseSignalMatch | null;
}

export interface DetectCapability {
  /** Pure offline URL/path heuristic (no network calls). */
  matchUrl?: (parsed: URL) => UrlHeuristicMatch | null;
  /** Inspect an unauthenticated root GET response (headers, cookies, redirect location, bounded HTML). */
  matchRootResponse?: (ctx: DetectResponseContext) => ResponseSignalMatch | null;
  /** Optional lightweight unauthenticated public probes run only when offline + root signals are inconclusive. */
  probes?: readonly PublicProbeSpec[];
}

export interface OAuthEndpoints {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  revocationEndpoint?: string;
}

export interface OAuthCapability {
  /** Resolve HTTPS OAuth 2.0 endpoints for a configured school base URL. */
  resolveEndpoints: (origin: string) => OAuthEndpoints;
  /** Default read-only OAuth scopes requested during authorization. */
  defaultScopes: readonly string[];
  /** Optional write scopes requested only when explicitly opted in on a write-enabled profile. */
  writeScopes?: readonly string[];
  /** Whether a user/institution-registered client_id is required (defaults to true). */
  requiresClientId?: boolean;
  /** Optional public native client ID (never embed client secrets). */
  defaultClientId?: string;
  /** Loopback callback path on 127.0.0.1 (defaults to '/oauth/callback'). */
  callbackPath?: string;
  /** Optional static query params appended to the authorization URL (e.g. access_type=offline). */
  extraAuthParams?: Readonly<Record<string, string>>;
}

export interface CredentialCandidate {
  kind: 'cookie' | 'token' | 'oauth';
  value: string;
  userAgent?: string;
}

/** The payload is opaque to core; the platform validates its own stored format. */
export interface StoredCredential {
  kind: string;
  value: string;
  userAgent?: string;
  validatedAt: string;
}

export interface RuntimeContext {
  profileId: string;
  /** Normalized HTTPS base URL (origin, or origin + subpath when supportsSubpath is true). */
  origin: string;
  stateHome: string;
  /** Effective write policy for this profile × platform worker. Defaults to 'readonly'. */
  writeMode?: WriteMode;
  /** Effective maximum upload size in bytes for write tools. */
  maxUploadBytes?: number;
}

/** Loaded only inside a dedicated platform/profile worker, never the public MCP process. */
export interface PlatformRuntime {
  configure(context: RuntimeContext): void;
  validate(context: RuntimeContext, candidate: CredentialCandidate): Promise<StoredCredential>;
  install(
    context: RuntimeContext,
    credential: StoredCredential | null,
    persist: (credential: StoredCredential) => Promise<void>,
  ): Promise<void>;
  serve(): Promise<void>;
}

export interface ReadCall {
  tool: string;
  args?: Record<string, unknown>;
}

export interface OverviewPlan {
  calls: ReadCall[];
  /** Scope is returned under this platform's ID; never claim exhaustive coverage. */
  scope: Record<string, unknown>;
  /** Existing response fields only; new integrations should use the namespaced scope above. */
  legacyScope?: Record<string, unknown>;
}

export interface PlatformDefinition {
  /** Stable lowercase ID: config key, CLI command, vault slot. Do not rename released IDs. */
  id: string;
  label: string;
  /** Supported authentication modes for this platform (defaults to ['cookie']). */
  authModes?: readonly AuthMode[];
  /** OAuth 2.0 PKCE descriptor; required when authModes includes 'oauth'. */
  oauth?: OAuthCapability;
  /** Whether deployments under an HTTPS URL subpath (e.g. https://school.edu/moodle) are supported. */
  supportsSubpath?: boolean;
  /** All upstream environment namespaces that must be cleared before importing the runtime. */
  environmentPrefixes: readonly string[];
  /** Exact names only. MCP readOnlyHint and name prefixes do not grant permission. */
  readTools: readonly string[];
  /** Reviewed remote reads that save local files; never available through read-only MCP calls. */
  localFileTools?: readonly string[];
  /** Optional declarative descriptor for `lms download` / `lms_download_file`. */
  download?: DownloadCapability;
  /** Reviewed remote write tools; gated by per-profile write policy and explicit confirmation. */
  writeTools?: readonly WriteToolDefinition[];
  /** Optional declarative CLI shortcut mappings for `lms upload` / `lms submit` / `lms reply`. */
  writeActions?: WriteActionsCapability;
  /** Optional school discovery capability metadata for `lms schools search`. */
  discovery?: DiscoveryCapability;
  /** Optional URL heuristic and safe unauthenticated fingerprint probes for `lms detect` / `lms setup --url`. */
  detect?: DetectCapability;
  aliases: Readonly<Record<string, string>>;
  courseArgument: { name: string; type: 'number' | 'string' };
  /** Cookie-capture policy for the isolated Electron login window. Required when authModes includes 'cookie' (the default); omit for OAuth-only or token-only platforms. */
  login?: {
    cookieNames: RegExp;
    sessionCookieNames: readonly string[];
    /** Optional regex matching institution-customized session cookies (e.g. MoodleSession*). */
    sessionCookiePattern?: RegExp;
    probePath: string;
  };
  probes: { identity: ReadCall; courses: ReadCall };
  /** Omit when no safe bounded overview is available; core reports the coverage gap. */
  overview?: (options: { days: number; now: Date }) => OverviewPlan;
  limitations: string;
  loadRuntime: () => Promise<PlatformRuntime>;
}
