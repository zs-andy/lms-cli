/** Public contract for built-in, reviewed platform integrations. No vendor imports here. */
export type AuthMode = 'cookie' | 'token';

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

export interface DownloadCapability {
  /** Exact tool name in localFileTools used by `lms download` / `lms_download_file`. */
  tool: string;
  note: string;
}

export interface DiscoveryCapability {
  mode: 'online-directory' | 'preset-and-manual';
  sourceId: string;
  note: string;
}

export interface CredentialCandidate {
  kind: 'cookie' | 'token';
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
  /** Optional school discovery capability metadata for `lms schools search`. */
  discovery?: DiscoveryCapability;
  aliases: Readonly<Record<string, string>>;
  courseArgument: { name: string; type: 'number' | 'string' };
  login: {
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
