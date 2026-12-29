import { randomUUID } from "node:crypto";
import { AppError, type StagedUnavailableReason } from "@lapin/shared";
import { reportCleanupFailure } from "./cleanup-failure.js";
import type { GcodeStore } from "./gcode-store.js";

export interface StagedUploadEntry {
  readonly id: string;
  readonly userId: string;
  readonly filename: string;
  readonly sha256: string;
  readonly filePath: string;
  readonly sizeBytes: number;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
}

interface InternalStagedEntry extends StagedUploadEntry {
  inUseCount: number;
  consuming: boolean;
  removed: boolean;
}

export interface StagedUploadLimits {
  ttlMs: number;
  maxPerUser: number;
  maxGlobalEntries: number;
  maxTotalBytes: number;
}

export interface StagedUploadStageResult {
  entry: StagedUploadEntry | null;
  unavailableReason: StagedUnavailableReason | null;
}

export interface StagedUploadAcquireResult {
  entry: StagedUploadEntry;
  /** `consume` discards the preview; `used` also records that it may have been printed or queued. */
  release: (options: { consume: boolean; used?: boolean }) => Promise<void>;
}

/** Previews that are gone but still get a precise answer. Beyond it, the oldest are forgotten. */
const MAX_REMEMBERED_PREVIEWS = 1000;

/**
 * In-memory registry of short-lived staged `.gcode` uploads produced by
 * `POST /api/gcode/analyze` so `POST /api/printers/:id/print` and
 * `POST /api/queue` can reuse the already-received file without transmitting
 * up to 200 MB a second time over mobile/Tailscale links.
 *
 * Storage accounting notes:
 * - Receiving a multipart upload always writes temporary bytes during streaming
 *   (even for duplicate or invalid files); invalid files are unlinked
 *   immediately and never admitted here.
 * - Permanent disk deduplication reuses `<sha256>.gcode` (0 extra permanent
 *   bytes for duplicate SHA-256 across jobs, queue items, or multi-tab previews).
 * - Both per-user slot limits (`maxPerUser`, supporting multiple open tabs)
 *   and global limits (`maxGlobalEntries` + `maxTotalBytes` across unique
 *   staged SHA-256 files) are enforced fail-closed.
 *
 * Single use: a preview leaves `entries` for good when it is used, so its id can never be
 * accepted again. The owners remembered afterwards only decide which refusal a late request
 * gets, and forgetting one cannot make a preview usable.
 */
export class StagedUploadStore {
  private readonly entries = new Map<string, InternalStagedEntry>();
  private readonly inUseShaCounts = new Map<string, number>();
  /** Owner of each preview that may have been printed or queued, oldest first. */
  private readonly usedOwners = new Map<string, string>();
  /** Owner of each preview that expired or was discarded without use, oldest first. */
  private readonly unusedOwners = new Map<string, string>();

  constructor(
    private readonly gcodeStore: GcodeStore,
    private readonly limits: StagedUploadLimits,
    private readonly isReferencedOutsideStaging: (sha256: string) => boolean,
  ) {}

  async stage(
    input: {
      userId: string;
      filename: string;
      sha256: string;
      filePath: string;
      sizeBytes: number;
      replaceStagedId?: string | undefined;
    },
    nowMs = Date.now(),
  ): Promise<StagedUploadEntry | null> {
    const result = await this.stageWithReason(input, nowMs);
    return result.entry;
  }

  async stageWithReason(
    input: {
      userId: string;
      filename: string;
      sha256: string;
      filePath: string;
      sizeBytes: number;
      replaceStagedId?: string | undefined;
    },
    nowMs = Date.now(),
  ): Promise<StagedUploadStageResult> {
    const evicted: Array<{ sha256: string; filePath: string }> = [];

    // 1. Reclaim expired non-in-use entries first.
    evicted.push(...this.collectExpiredEntries(nowMs));

    // 2. If the caller replaced a file in the same tab, release ONLY that tab's prior entry.
    if (input.replaceStagedId) {
      const prior = this.entries.get(input.replaceStagedId);
      if (prior && prior.userId === input.userId && !prior.removed) {
        prior.removed = true;
        if (prior.inUseCount === 0) {
          this.deleteEntry(prior, evicted);
        }
      }
    }

    // 3. Fail-closed feasibility check BEFORE evicting any idle entries of other users:
    //    never destroy valid idle previews if pinned (in-use) entries alone leave no room.
    if (input.sizeBytes > this.limits.maxTotalBytes) {
      await this.cleanupEvictedFiles(evicted);
      return { entry: null, unavailableReason: "file_exceeds_quota" };
    }

    const pinnedUserCount = this.countEntries(
      (entry) => entry.userId === input.userId && entry.inUseCount > 0,
    );
    if (pinnedUserCount >= this.limits.maxPerUser) {
      await this.cleanupEvictedFiles(evicted);
      return { entry: null, unavailableReason: "capacity_full" };
    }

    const pinnedGlobalCount = this.countEntries((entry) => entry.inUseCount > 0);
    if (pinnedGlobalCount >= this.limits.maxGlobalEntries) {
      await this.cleanupEvictedFiles(evicted);
      return { entry: null, unavailableReason: "capacity_full" };
    }

    const pinnedBytesMap = new Map<string, number>();
    for (const entry of this.entries.values()) {
      if (entry.inUseCount > 0 && !pinnedBytesMap.has(entry.sha256)) {
        pinnedBytesMap.set(entry.sha256, entry.sizeBytes);
      }
    }
    if (!pinnedBytesMap.has(input.sha256)) {
      pinnedBytesMap.set(input.sha256, input.sizeBytes);
    }
    let minRequiredGlobalBytes = 0;
    for (const size of pinnedBytesMap.values()) {
      minRequiredGlobalBytes += size;
    }
    if (minRequiredGlobalBytes > this.limits.maxTotalBytes) {
      await this.cleanupEvictedFiles(evicted);
      return { entry: null, unavailableReason: "capacity_full" };
    }

    // 4. Enforce per-user slot cap (LRU among idle entries of the same user).
    while (this.countForUser(input.userId) >= this.limits.maxPerUser) {
      const victim = this.findOldestIdleEntry(
        (entry) => entry.userId === input.userId,
      );
      if (!victim) {
        await this.cleanupEvictedFiles(evicted);
        return { entry: null, unavailableReason: "capacity_full" };
      }
      this.deleteEntry(victim, evicted);
    }

    // 5. Enforce global entry cap and global unique-bytes cap (LRU among all idle entries).
    while (
      this.entries.size >= this.limits.maxGlobalEntries ||
      this.computeProjectedTotalBytes(input.sha256, input.sizeBytes) >
        this.limits.maxTotalBytes
    ) {
      const victim = this.findOldestIdleEntry(() => true);
      if (!victim) {
        await this.cleanupEvictedFiles(evicted);
        return { entry: null, unavailableReason: "capacity_full" };
      }
      this.deleteEntry(victim, evicted);
    }

    const entry: InternalStagedEntry = {
      id: randomUUID(),
      userId: input.userId,
      filename: input.filename,
      sha256: input.sha256,
      filePath: input.filePath,
      sizeBytes: input.sizeBytes,
      createdAtMs: nowMs,
      expiresAtMs: nowMs + this.limits.ttlMs,
      inUseCount: 0,
      consuming: false,
      removed: false,
    };
    this.entries.set(entry.id, entry);

    await this.cleanupEvictedFiles(evicted);
    return { entry: toPublicEntry(entry), unavailableReason: null };
  }

  /**
   * Acquires a staged upload for consumption by `/print` or `/queue`, pinning
   * `inUseCount` and `inUseShaCounts` synchronously so concurrent sweeps, evictions,
   * or tab closes cannot unlink the file while disk revalidation/dispatch is in flight.
   */
  acquireForConsume(
    id: string,
    userId: string,
    nowMs = Date.now(),
  ): StagedUploadAcquireResult {
    this.assertNotFromAnotherUser(id, userId);
    if (this.usedOwners.has(id)) {
      throw new AppError("STAGED_UPLOAD_USED", 409, { stagedUploadId: id });
    }
    const entry = this.entries.get(id);
    // Checked before removal and expiry: a preview being sent right now did not merely expire.
    if (entry?.consuming) {
      throw new AppError("PRINTER_START_CONFLICT", 409, {
        stagedUploadId: id,
        reason: "Staged upload is already being submitted",
      });
    }
    if (!entry || entry.removed) {
      throw new AppError("STAGED_UPLOAD_EXPIRED", 409, { stagedUploadId: id });
    }
    if (entry.expiresAtMs <= nowMs) {
      if (entry.inUseCount === 0) {
        this.forgetEntry(entry);
        void this.cleanupShaIfOrphan(entry.sha256, entry.filePath).catch(reportCleanupFailure);
      }
      throw new AppError("STAGED_UPLOAD_EXPIRED", 409, { stagedUploadId: id });
    }

    entry.consuming = true;
    entry.inUseCount += 1;
    this.inUseShaCounts.set(
      entry.sha256,
      (this.inUseShaCounts.get(entry.sha256) ?? 0) + 1,
    );
    let released = false;
    const release = async (options: { consume: boolean; used?: boolean }): Promise<void> => {
      if (released) return;
      released = true;
      entry.consuming = false;
      entry.inUseCount = Math.max(0, entry.inUseCount - 1);
      const nextShaUses = (this.inUseShaCounts.get(entry.sha256) ?? 1) - 1;
      if (nextShaUses <= 0) {
        this.inUseShaCounts.delete(entry.sha256);
      } else {
        this.inUseShaCounts.set(entry.sha256, nextShaUses);
      }
      if (options.consume || options.used) {
        entry.removed = true;
      }
      if ((entry.removed || entry.expiresAtMs <= Date.now()) && entry.inUseCount === 0) {
        this.forgetEntry(entry, options.used);
        // The caller awaits this in `finally`, where a rejection would replace its own outcome.
        await this.cleanupShaIfOrphan(entry.sha256, entry.filePath).catch(reportCleanupFailure);
      }
    };

    return {
      entry: toPublicEntry(entry),
      release,
    };
  }

  /**
   * Explicitly releases a staged upload owned by `userId` (e.g. user cleared or
   * replaced the selected file in `UploadPage`). Keeps entry pinned in `this.entries`
   * until `inUseCount` reaches 0 so concurrent `/print` or `/queue` readers stay protected.
   */
  async releaseByUser(id: string, userId: string): Promise<boolean> {
    this.assertNotFromAnotherUser(id, userId);
    const entry = this.entries.get(id);
    if (!entry || entry.removed) {
      return false;
    }
    entry.removed = true;
    if (entry.inUseCount === 0) {
      this.forgetEntry(entry);
      // The preview is already gone, so its owner gets the same answer either way.
      await this.cleanupShaIfOrphan(entry.sha256, entry.filePath).catch(reportCleanupFailure);
    }
    return true;
  }

  async sweepExpired(nowMs = Date.now()): Promise<number> {
    const evicted = this.collectExpiredEntries(nowMs);
    if (evicted.length > 0) {
      await this.cleanupEvictedFiles(evicted);
    }
    return evicted.length;
  }

  hasActiveSha256(sha256: string, nowMs = Date.now()): boolean {
    if ((this.inUseShaCounts.get(sha256) ?? 0) > 0) {
      return true;
    }
    for (const entry of this.entries.values()) {
      if (entry.sha256 !== sha256) continue;
      if (entry.inUseCount > 0) {
        return true;
      }
      if (!entry.removed && entry.expiresAtMs > nowMs) {
        return true;
      }
    }
    return false;
  }

  getStats(nowMs = Date.now()): {
    activeEntries: number;
    uniqueBytes: number;
  } {
    let activeEntries = 0;
    const seen = new Map<string, number>();
    for (const entry of this.entries.values()) {
      if (entry.inUseCount > 0 || (!entry.removed && entry.expiresAtMs > nowMs)) {
        activeEntries += 1;
        if (!seen.has(entry.sha256)) {
          seen.set(entry.sha256, entry.sizeBytes);
        }
      }
    }
    let uniqueBytes = 0;
    for (const size of seen.values()) {
      uniqueBytes += size;
    }
    return { activeEntries, uniqueBytes };
  }

  /** The same bare refusal in every state, so it says nothing about someone else's preview. */
  private assertNotFromAnotherUser(id: string, userId: string): void {
    const owner =
      this.entries.get(id)?.userId ?? this.usedOwners.get(id) ?? this.unusedOwners.get(id);
    if (owner !== undefined && owner !== userId) {
      throw new AppError("FORBIDDEN", 403);
    }
  }

  private forgetEntry(entry: InternalStagedEntry, used = false): void {
    entry.removed = true;
    this.entries.delete(entry.id);
    const owners = used ? this.usedOwners : this.unusedOwners;
    owners.set(entry.id, entry.userId);
    if (owners.size > MAX_REMEMBERED_PREVIEWS) {
      owners.delete(owners.keys().next().value!);
    }
  }

  private collectExpiredEntries(
    nowMs: number,
  ): Array<{ sha256: string; filePath: string }> {
    const evicted: Array<{ sha256: string; filePath: string }> = [];
    for (const entry of this.entries.values()) {
      if ((entry.removed || entry.expiresAtMs <= nowMs) && entry.inUseCount === 0) {
        this.deleteEntry(entry, evicted);
      }
    }
    return evicted;
  }

  private deleteEntry(
    entry: InternalStagedEntry,
    evicted: Array<{ sha256: string; filePath: string }>,
  ): void {
    this.forgetEntry(entry);
    evicted.push({ sha256: entry.sha256, filePath: entry.filePath });
  }

  private countEntries(
    predicate: (entry: InternalStagedEntry) => boolean,
  ): number {
    let count = 0;
    for (const entry of this.entries.values()) {
      if (predicate(entry)) {
        count += 1;
      }
    }
    return count;
  }

  private countForUser(userId: string): number {
    let count = 0;
    for (const entry of this.entries.values()) {
      if (entry.userId === userId && (!entry.removed || entry.inUseCount > 0)) {
        count += 1;
      }
    }
    return count;
  }

  private findOldestIdleEntry(
    predicate: (entry: InternalStagedEntry) => boolean,
  ): InternalStagedEntry | null {
    let oldest: InternalStagedEntry | null = null;
    for (const entry of this.entries.values()) {
      if (entry.removed || entry.inUseCount > 0) continue;
      if (!predicate(entry)) continue;
      if (!oldest || entry.createdAtMs < oldest.createdAtMs) {
        oldest = entry;
      }
    }
    return oldest;
  }

  private computeProjectedTotalBytes(
    candidateSha: string,
    candidateSizeBytes: number,
  ): number {
    const seen = new Map<string, number>();
    for (const entry of this.entries.values()) {
      if (entry.removed && entry.inUseCount === 0) continue;
      if (!seen.has(entry.sha256)) {
        seen.set(entry.sha256, entry.sizeBytes);
      }
    }
    if (!seen.has(candidateSha)) {
      seen.set(candidateSha, candidateSizeBytes);
    }
    let total = 0;
    for (const size of seen.values()) {
      total += size;
    }
    return total;
  }

  private async cleanupEvictedFiles(
    evicted: Array<{ sha256: string; filePath: string }>,
  ): Promise<void> {
    const unique = new Map<string, string>();
    for (const item of evicted) {
      unique.set(item.sha256, item.filePath);
    }
    for (const [sha256, filePath] of unique.entries()) {
      await this.cleanupShaIfOrphan(sha256, filePath);
    }
  }

  private async cleanupShaIfOrphan(
    sha256: string,
    filePath: string,
  ): Promise<void> {
    await this.gcodeStore.cleanupUnreferencedSha(
      sha256,
      filePath,
      (sha) => this.hasActiveSha256(sha) || this.isReferencedOutsideStaging(sha),
      true,
    );
  }
}

function toPublicEntry(entry: InternalStagedEntry): StagedUploadEntry {
  return {
    id: entry.id,
    userId: entry.userId,
    filename: entry.filename,
    sha256: entry.sha256,
    filePath: entry.filePath,
    sizeBytes: entry.sizeBytes,
    createdAtMs: entry.createdAtMs,
    expiresAtMs: entry.expiresAtMs,
  };
}
