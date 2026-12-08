import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { SecretHandle, secretHandle } from "@agents-clock/extension-sdk";

export interface SecretStore {
  setSecret(name: string, value: string): SecretHandle;
  getSecret(name: string): string | null;
  deleteSecret(name: string): boolean;
  listSecretNames(): string[];
  getHandle(name: string): SecretHandle | null;
}

export class SecretRedactor {
  private secrets = new Map<string, string>();

  register(name: string, value: string): void {
    if (value && value.length >= 4) {
      this.secrets.set(name, value);
    }
  }

  unregister(name: string): void {
    this.secrets.delete(name);
  }

  redactString(input: string): string {
    let out = input;
    for (const [name, value] of this.secrets.entries()) {
      if (out.includes(value)) {
        out = out.split(value).join(`[REDACTED:${name}]`);
      }
    }
    return out;
  }

  redactValue<T>(val: T): T {
    if (typeof val === "string") {
      return this.redactString(val) as T;
    }
    if (Array.isArray(val)) {
      return val.map((item) => this.redactValue(item)) as T;
    }
    if (val && typeof val === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        out[k] = this.redactValue(v);
      }
      return out as T;
    }
    return val;
  }
}

export interface KeychainRunner {
  execSecurity(args: string[]): string;
}

const defaultKeychainRunner: KeychainRunner = {
  execSecurity(args: string[]): string {
    return execFileSync("/usr/bin/security", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  },
};

/**
 * macOS Keychain-backed secret store using `/usr/bin/security`.
 */
export class MacOSKeychainSecretStore implements SecretStore {
  private readonly indexPath: string;

  constructor(
    private readonly serviceName: string,
    private readonly metaDir: string,
    private readonly redactor: SecretRedactor,
    private readonly runner: KeychainRunner = defaultKeychainRunner
  ) {
    fs.mkdirSync(this.metaDir, { recursive: true, mode: 0o700 });
    this.indexPath = path.join(this.metaDir, "keychain-index.json");
  }

  private readIndex(): string[] {
    if (!fs.existsSync(this.indexPath)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(this.indexPath, "utf8"));
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  private writeIndex(names: string[]): void {
    fs.writeFileSync(this.indexPath, JSON.stringify([...new Set(names)].sort()), {
      mode: 0o600,
    });
  }

  setSecret(name: string, value: string): SecretHandle {
    this.runner.execSecurity([
      "add-generic-password",
      "-U",
      "-s",
      this.serviceName,
      "-a",
      name,
      "-w",
      value,
    ]);
    const names = this.readIndex();
    names.push(name);
    this.writeIndex(names);
    this.redactor.register(name, value);
    return secretHandle(name);
  }

  getSecret(name: string): string | null {
    try {
      const raw = this.runner.execSecurity([
        "find-generic-password",
        "-s",
        this.serviceName,
        "-a",
        name,
        "-w",
      ]);
      const val = raw.replace(/\r?\n$/, "");
      this.redactor.register(name, val);
      return val;
    } catch {
      return null;
    }
  }

  deleteSecret(name: string): boolean {
    try {
      this.runner.execSecurity([
        "delete-generic-password",
        "-s",
        this.serviceName,
        "-a",
        name,
      ]);
      this.writeIndex(this.readIndex().filter((n) => n !== name));
      this.redactor.unregister(name);
      return true;
    } catch {
      return false;
    }
  }

  listSecretNames(): string[] {
    return this.readIndex();
  }

  getHandle(name: string): SecretHandle | null {
    return this.readIndex().includes(name) ? secretHandle(name) : null;
  }
}

/**
 * Local AES-256-GCM encrypted vault secret store for headless/test execution
 * when macOS Keychain prompts are disabled.
 */
export class EncryptedVaultSecretStore implements SecretStore {
  private readonly vaultPath: string;
  private readonly keyBytes: Buffer;

  constructor(
    private readonly corePrivateDir: string,
    private readonly redactor: SecretRedactor,
    passphrase: string = process.env.AGENTS_CLOCK_VAULT_KEY ||
      "agents-clock-local-vault-default-key-material"
  ) {
    fs.mkdirSync(this.corePrivateDir, { recursive: true, mode: 0o700 });
    this.vaultPath = path.join(this.corePrivateDir, "secrets.vault");
    this.keyBytes = crypto.scryptSync(
      passphrase,
      `agents-clock-vault:${path.basename(corePrivateDir)}`,
      32
    );
    // Pre-register existing secret values in redactor without exposing them
    const map = this.loadMap();
    for (const [k, v] of Object.entries(map)) {
      this.redactor.register(k, v);
    }
  }

  private loadMap(): Record<string, string> {
    if (!fs.existsSync(this.vaultPath)) return {};
    const payload = JSON.parse(fs.readFileSync(this.vaultPath, "utf8")) as {
      iv: string;
      tag: string;
      ciphertext: string;
    };
    const decipher = crypto.createDecipheriv(
      "aes-256-gcm",
      this.keyBytes,
      Buffer.from(payload.iv, "hex")
    );
    decipher.setAuthTag(Buffer.from(payload.tag, "hex"));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(payload.ciphertext, "hex")),
      decipher.final(),
    ]).toString("utf8");
    return JSON.parse(plain) as Record<string, string>;
  }

  private saveMap(map: Record<string, string>): void {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", this.keyBytes, iv);
    const enc = Buffer.concat([
      cipher.update(JSON.stringify(map), "utf8"),
      cipher.final(),
    ]);
    const tag = cipher.getAuthTag();
    fs.writeFileSync(
      this.vaultPath,
      JSON.stringify({
        iv: iv.toString("hex"),
        tag: tag.toString("hex"),
        ciphertext: enc.toString("hex"),
      }),
      { mode: 0o600 }
    );
  }

  setSecret(name: string, value: string): SecretHandle {
    const map = this.loadMap();
    map[name] = value;
    this.saveMap(map);
    this.redactor.register(name, value);
    return secretHandle(name);
  }

  getSecret(name: string): string | null {
    const map = this.loadMap();
    const val = map[name] ?? null;
    if (val !== null) {
      this.redactor.register(name, val);
    }
    return val;
  }

  deleteSecret(name: string): boolean {
    const map = this.loadMap();
    if (!(name in map)) return false;
    delete map[name];
    this.saveMap(map);
    this.redactor.unregister(name);
    return true;
  }

  listSecretNames(): string[] {
    return Object.keys(this.loadMap()).sort();
  }

  getHandle(name: string): SecretHandle | null {
    const map = this.loadMap();
    return name in map ? secretHandle(name) : null;
  }
}

export function createDefaultSecretStore(
  corePrivateDir: string,
  redactor: SecretRedactor
): SecretStore {
  const mode = process.env.AGENTS_CLOCK_KEYCHAIN_MODE || "keychain";
  if (mode === "vault") {
    return new EncryptedVaultSecretStore(corePrivateDir, redactor);
  }
  const service = `com.agentsclock.secrets.${crypto
    .createHash("sha256")
    .update(path.resolve(corePrivateDir))
    .digest("hex")
    .slice(0, 12)}`;
  return new MacOSKeychainSecretStore(service, corePrivateDir, redactor);
}

export function ensureDbMasterKey(secretStore: SecretStore): string {
  const existing = secretStore.getSecret("system:db_master_key");
  if (existing && /^[0-9a-f]{64}$/i.test(existing)) {
    return existing;
  }
  const generated = crypto.randomBytes(32).toString("hex");
  secretStore.setSecret("system:db_master_key", generated);
  return generated;
}
