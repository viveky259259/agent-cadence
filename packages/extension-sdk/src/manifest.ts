import {
  EscalationPolicySpec,
  PipelineStepSpec,
  ScheduleSpec,
} from "./types.js";
import { CORE_EXTENSION_API_VERSION, isCompatibleCoreApi } from "./version.js";

export interface CapabilitySpec {
  network?: string[];
  filesystem?: {
    read?: string[];
    write?: string[];
  };
  browserProfiles?: string[];
  secrets?: string[];
  outsideEffects?: boolean;
  events?: string[];
}

export interface TriggerContribution {
  id: string;
  name: string;
  description: string;
  payloadSchema?: Record<string, unknown>;
  configSchema?: Record<string, unknown>;
}

export interface ActionContribution {
  id: string;
  name: string;
  description: string;
  hasOutsideEffects: boolean;
  exposeAsAiTool?: boolean;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
}

export interface NotifierContribution {
  id: string;
  name: string;
  description: string;
  supportsAlarmSound?: boolean;
  configSchema?: Record<string, unknown>;
}

export interface ContextSourceContribution {
  id: string;
  name: string;
  description: string;
  configSchema?: Record<string, unknown>;
  producedFactsSchema?: Record<string, unknown>;
}

export interface ComparatorContribution {
  id: string;
  name: string;
  description: string;
  configSchema?: Record<string, unknown>;
}

export interface TemplateContribution {
  id: string;
  name: string;
  description: string;
  parametersSchema?: Record<string, unknown>;
  bundleSchemaIds?: string[];
  resultSchemaId?: string;
  defaultTags?: string[];
  schedules: ScheduleSpec[];
  contextSources?: Array<{ sourceId: string; config?: Record<string, unknown> }>;
  pipeline: PipelineStepSpec[];
  escalationPolicy?: EscalationPolicySpec;
  deadlineTemplate?: {
    fromParamOrFact: string;
    countdownMinutes: number[];
  };
}

export interface UiPanelContribution {
  id: string;
  name: string;
  description: string;
  slot: "task_detail" | "timeline";
  matchTagsOrSchemas?: string[];
}

export interface SchemaContribution {
  id: string;
  kind: "bundle" | "facts" | "result";
  description: string;
  jsonSchema: Record<string, unknown>;
}

export interface ExtensionContributions {
  triggers?: TriggerContribution[];
  actions?: ActionContribution[];
  notifiers?: NotifierContribution[];
  contextSources?: ContextSourceContribution[];
  comparators?: ComparatorContribution[];
  templates?: TemplateContribution[];
  uiPanels?: UiPanelContribution[];
  schemas?: SchemaContribution[];
}

export interface ExtensionManifest {
  id: string;
  name: string;
  version: string;
  coreApiVersion: string;
  description: string;
  entrypoint?: string;
  capabilities: CapabilitySpec;
  contributions: ExtensionContributions;
}

export class ManifestValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ManifestValidationError";
  }
}

export class IncompatibleApiVersionError extends Error {
  constructor(
    public readonly extensionId: string,
    public readonly requiredRange: string,
    public readonly coreVersion: string = CORE_EXTENSION_API_VERSION
  ) {
    super(
      `Extension "${extensionId}" requires coreApiVersion "${requiredRange}", incompatible with Core "${coreVersion}"`
    );
    this.name = "IncompatibleApiVersionError";
  }
}

const VALID_ID_RE = /^[a-z0-9][a-z0-9._-]{1,127}$/;

function assertNonEmptyString(val: unknown, field: string): asserts val is string {
  if (typeof val !== "string" || val.trim().length === 0) {
    throw new ManifestValidationError(`Manifest field "${field}" must be a non-empty string`);
  }
}

function assertObject(val: unknown, field: string): asserts val is Record<string, unknown> {
  if (typeof val !== "object" || val === null || Array.isArray(val)) {
    throw new ManifestValidationError(`Manifest field "${field}" must be an object`);
  }
}

export function validateManifest(raw: unknown): ExtensionManifest {
  assertObject(raw, "root");
  assertNonEmptyString(raw.id, "id");
  if (!VALID_ID_RE.test(raw.id)) {
    throw new ManifestValidationError(
      `Manifest id "${raw.id}" must match ${VALID_ID_RE.source}`
    );
  }
  assertNonEmptyString(raw.name, "name");
  assertNonEmptyString(raw.version, "version");
  assertNonEmptyString(raw.coreApiVersion, "coreApiVersion");
  assertNonEmptyString(raw.description, "description");
  if (raw.entrypoint !== undefined) {
    assertNonEmptyString(raw.entrypoint, "entrypoint");
  }

  assertObject(raw.capabilities ?? {}, "capabilities");
  const capabilities = (raw.capabilities ?? {}) as CapabilitySpec;
  if (capabilities.network !== undefined && !Array.isArray(capabilities.network)) {
    throw new ManifestValidationError(`capabilities.network must be an array of host patterns`);
  }
  if (capabilities.secrets !== undefined && !Array.isArray(capabilities.secrets)) {
    throw new ManifestValidationError(`capabilities.secrets must be an array of secret names`);
  }
  if (
    capabilities.browserProfiles !== undefined &&
    !Array.isArray(capabilities.browserProfiles)
  ) {
    throw new ManifestValidationError(
      `capabilities.browserProfiles must be an array of profile names`
    );
  }
  if (capabilities.events !== undefined && !Array.isArray(capabilities.events)) {
    throw new ManifestValidationError(`capabilities.events must be an array of event types`);
  }

  assertObject(raw.contributions ?? {}, "contributions");
  const contributions = (raw.contributions ?? {}) as ExtensionContributions;

  const actions = contributions.actions ?? [];
  for (const act of actions) {
    assertNonEmptyString(act.id, "contributions.actions[].id");
    assertNonEmptyString(act.name, "contributions.actions[].name");
    assertObject(act.inputSchema, `contributions.actions[${act.id}].inputSchema`);
    if (typeof act.hasOutsideEffects !== "boolean") {
      throw new ManifestValidationError(
        `Action "${act.id}" must explicitly declare boolean hasOutsideEffects`
      );
    }
    if (act.hasOutsideEffects && act.exposeAsAiTool) {
      throw new ManifestValidationError(
        `Action "${act.id}" cannot set exposeAsAiTool=true when hasOutsideEffects=true`
      );
    }
    if (act.hasOutsideEffects && !capabilities.outsideEffects) {
      throw new ManifestValidationError(
        `Extension "${raw.id}" defines outside-effect action "${act.id}" without declaring capabilities.outsideEffects=true`
      );
    }
  }

  for (const trig of contributions.triggers ?? []) {
    assertNonEmptyString(trig.id, "contributions.triggers[].id");
    assertNonEmptyString(trig.name, "contributions.triggers[].name");
  }
  for (const not of contributions.notifiers ?? []) {
    assertNonEmptyString(not.id, "contributions.notifiers[].id");
    assertNonEmptyString(not.name, "contributions.notifiers[].name");
  }
  for (const src of contributions.contextSources ?? []) {
    assertNonEmptyString(src.id, "contributions.contextSources[].id");
    assertNonEmptyString(src.name, "contributions.contextSources[].name");
  }
  for (const cmp of contributions.comparators ?? []) {
    assertNonEmptyString(cmp.id, "contributions.comparators[].id");
    assertNonEmptyString(cmp.name, "contributions.comparators[].name");
  }
  for (const tpl of contributions.templates ?? []) {
    assertNonEmptyString(tpl.id, "contributions.templates[].id");
    assertNonEmptyString(tpl.name, "contributions.templates[].name");
    if (!Array.isArray(tpl.schedules)) {
      throw new ManifestValidationError(`Template "${tpl.id}" must define a schedules array`);
    }
    if (!Array.isArray(tpl.pipeline)) {
      throw new ManifestValidationError(`Template "${tpl.id}" must define a pipeline array`);
    }
  }
  for (const panel of contributions.uiPanels ?? []) {
    assertNonEmptyString(panel.id, "contributions.uiPanels[].id");
    assertNonEmptyString(panel.name, "contributions.uiPanels[].name");
    if (panel.slot !== "task_detail" && panel.slot !== "timeline") {
      throw new ManifestValidationError(
        `UI panel "${panel.id}" slot must be "task_detail" or "timeline"`
      );
    }
  }
  for (const schema of contributions.schemas ?? []) {
    assertNonEmptyString(schema.id, "contributions.schemas[].id");
    if (schema.kind !== "bundle" && schema.kind !== "facts" && schema.kind !== "result") {
      throw new ManifestValidationError(
        `Schema "${schema.id}" kind must be "bundle", "facts", or "result"`
      );
    }
    assertObject(schema.jsonSchema, `contributions.schemas[${schema.id}].jsonSchema`);
  }

  return raw as unknown as ExtensionManifest;
}

export function assertCompatibleManifest(
  raw: unknown,
  coreVersion: string = CORE_EXTENSION_API_VERSION
): ExtensionManifest {
  const manifest = validateManifest(raw);
  if (!isCompatibleCoreApi(manifest.coreApiVersion, coreVersion)) {
    throw new IncompatibleApiVersionError(manifest.id, manifest.coreApiVersion, coreVersion);
  }
  return manifest;
}
