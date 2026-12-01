import { createHash } from "node:crypto";
import { NotFoundError, ValidationError } from "../../../shared/errors.ts";
import type { SshKey, SshKeyType } from "../../types.ts";
import type { SshKeyRepository } from "./ssh-key.repository.ts";

/** How long a key generated in the console stays valid. Its private half
 * was shown in a browser once, so it gets a lifetime; an uploaded key is the
 * person's own and keeps whatever expiry they chose (none by default). */
export const GENERATED_SSH_KEY_TTL_DAYS = 90;

interface CreateOptions {
  userId: string;
  username: string;
  publicKey: string;
  name: string;
  type: SshKeyType;
  expiresAt?: string;
}

/**
 * SSH public keys → sandbox SSH access. Which keys reach a given sandbox is
 * `sandboxSshKeys` (control/sandbox-access.ts): resolved at boot into
 * `RuntimeCreateOptions.authorizedKeys`, and per connection by the SSH
 * gateway.
 */
export class SshKeyService {
  constructor(private readonly sshKeyRepository: SshKeyRepository) {}

  listByUserId(userId: string): SshKey[] {
    return this.sshKeyRepository.listByUserId(userId);
  }

  getAllValidKeys(): SshKey[] {
    const now = new Date().toISOString();
    return this.sshKeyRepository
      .listAll()
      .filter((key) => !key.expiresAt || key.expiresAt > now);
  }

  getById(id: string): SshKey | undefined {
    return this.sshKeyRepository.getById(id);
  }

  create(options: CreateOptions): SshKey {
    const publicKey = options.publicKey.trim();
    if (!this.isValidPublicKey(publicKey)) {
      throw new ValidationError("Invalid SSH public key format");
    }
    return this.sshKeyRepository.create({
      ...options,
      publicKey,
      fingerprint: this.computeFingerprint(publicKey),
      expiresAt: this.expiryFor(options.type, options.expiresAt),
    });
  }

  /** A generated key never outlives `GENERATED_SSH_KEY_TTL_DAYS`, whatever
   * the caller asked for; a shorter requested expiry is kept. */
  private expiryFor(
    type: SshKeyType,
    requested: string | undefined,
  ): string | undefined {
    const requestedMs =
      requested === undefined ? undefined : Date.parse(requested);
    if (requestedMs !== undefined && Number.isNaN(requestedMs)) {
      throw new ValidationError("Invalid SSH key expiry date");
    }
    if (type !== "generated") {
      return requestedMs === undefined
        ? undefined
        : new Date(requestedMs).toISOString();
    }
    const maxMs = Date.now() + GENERATED_SSH_KEY_TTL_DAYS * 86_400_000;
    return new Date(Math.min(requestedMs ?? maxMs, maxMs)).toISOString();
  }

  delete(id: string, userId: string): void {
    const existing = this.sshKeyRepository.getById(id);
    if (!existing) throw new NotFoundError("SshKey", id);
    if (existing.userId !== userId) {
      throw new ValidationError("Cannot delete another user's SSH key");
    }
    this.sshKeyRepository.delete(id);
  }

  cleanupExpired(): number {
    return this.sshKeyRepository.deleteExpired();
  }

  hasKeysForUser(userId: string): boolean {
    return this.sshKeyRepository.listByUserId(userId).length > 0;
  }

  private isValidPublicKey(key: string): boolean {
    // One line only: a newline would smuggle extra authorized_keys entries.
    if (/[\r\n]/.test(key)) return false;
    const trimmed = key.trim();
    return /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-\S+|ssh-dss)\s+\S+/.test(trimmed);
  }

  private computeFingerprint(publicKey: string): string {
    const parts = publicKey.trim().split(/\s+/);
    const keyDataBase64 = parts[1];
    if (!keyDataBase64) throw new ValidationError("Invalid public key format");
    const keyData = Buffer.from(keyDataBase64, "base64");
    const hash = createHash("sha256").update(keyData).digest("base64");
    return `SHA256:${hash.replace(/=+$/, "")}`;
  }
}
