import AjvPkg, { ValidateFunction } from "ajv";
import addFormatsPkg from "ajv-formats";
import { SchemaContribution } from "@agents-clock/extension-sdk";

type AjvConstructor = new (opts?: Record<string, unknown>) => {
  compile(schema: Record<string, unknown>): ValidateFunction;
};

const AjvCtor = (
  (AjvPkg as unknown as { default?: AjvConstructor }).default ??
  (AjvPkg as unknown as AjvConstructor)
);

const addFormatsFn = (
  (addFormatsPkg as unknown as { default?: (ajv: unknown) => void }).default ??
  (addFormatsPkg as unknown as (ajv: unknown) => void)
);

export class SchemaValidationError extends Error {
  constructor(
    public readonly schemaId: string,
    public readonly errors: string[]
  ) {
    super(`Schema validation failed for "${schemaId}": ${errors.join("; ")}`);
    this.name = "SchemaValidationError";
  }
}

export class SchemaRegistry {
  private readonly ajv: InstanceType<AjvConstructor>;
  private readonly schemas = new Map<
    string,
    { ownerExtensionId: string; contribution: SchemaContribution; validator: ValidateFunction }
  >();

  constructor() {
    this.ajv = new AjvCtor({ allErrors: true, strict: false });
    addFormatsFn(this.ajv);
  }

  register(ownerExtensionId: string, contribution: SchemaContribution): void {
    const validator = this.ajv.compile(contribution.jsonSchema);
    this.schemas.set(contribution.id, { ownerExtensionId, contribution, validator });
  }

  unregisterByExtension(extensionId: string): void {
    for (const [id, entry] of this.schemas) {
      if (entry.ownerExtensionId === extensionId) {
        this.schemas.delete(id);
      }
    }
  }

  get(schemaId: string): SchemaContribution | undefined {
    return this.schemas.get(schemaId)?.contribution;
  }

  compileAdHoc(jsonSchema: Record<string, unknown>): ValidateFunction {
    return this.ajv.compile(jsonSchema);
  }

  validate(schemaId: string, value: unknown): void {
    const entry = this.schemas.get(schemaId);
    if (!entry) {
      throw new Error(`Unknown schema "${schemaId}"`);
    }
    const ok = entry.validator(value);
    if (!ok) {
      const msgs = (entry.validator.errors ?? []).map(
        (e) => `${e.instancePath || "/"} ${e.message ?? "invalid"}`
      );
      throw new SchemaValidationError(schemaId, msgs);
    }
  }

  validateAdHoc(label: string, jsonSchema: Record<string, unknown>, value: unknown): void {
    const validate = this.ajv.compile(jsonSchema);
    const ok = validate(value);
    if (!ok) {
      const msgs = (validate.errors ?? []).map(
        (e) => `${e.instancePath || "/"} ${e.message ?? "invalid"}`
      );
      throw new SchemaValidationError(label, msgs);
    }
  }

  listAll(): SchemaContribution[] {
    return [...this.schemas.values()].map((e) => e.contribution);
  }
}
