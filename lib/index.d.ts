/**
 * dsh-opencharly — OpenCharly's native DeepSeek Harness plugin: dsh's Claude Code hooks bridge
 * running the checkout's own hook scripts, the `SOUL.md` prompt section and the goal re-arm.
 *
 * @module dsh-opencharly
 */

import type { Context } from '@deepseek-ai/cordis';

/** Cordis plugin name; the profile entry's `id` is `dsh-opencharly`. */
export declare const name = 'dsh-opencharly';

/** Required cordis services: `systemPrompt`. */
export declare const inject: string[];

/** The complete default configuration; every field is optional in the profile row. */
export interface OpenCharlyConfig {
  soul?: {
    enabled?: boolean;
    path?: string;
    sectionName?: string;
    orderName?: string;
    order?: number | null;
    maxBytes?: number;
    requireUmbrellaMarker?: boolean;
    warnOnMissing?: boolean;
  };
  rearm?: {
    enabled?: boolean;
    /** The only goal phase the seam re-arms. Default `'active'`. */
    phase?: string;
  };
}

/** The fully populated shape {@link normalizeConfig} returns. */
export interface NormalizedConfig {
  soul: Required<NonNullable<OpenCharlyConfig['soul']>>;
  rearm: Required<NonNullable<OpenCharlyConfig['rearm']>>;
}

export declare const DEFAULT_CONFIG: Readonly<NormalizedConfig>;
export declare function normalizeConfig(raw: unknown): NormalizedConfig;
/** The nearest directory at or above `start` that holds an OpenCharly checkout's hook scripts. */
export declare function umbrellaRoot(start: string | null | undefined): string | null;
export declare const SOUL_HEADER: string;
export declare const SOUL_MISSING_WARNING: string;
export declare function readSoul(path: string, options?: { maxBytes?: number }): string;
export declare function soulSectionText(text: string, options?: { warnOnMissing?: boolean }): string;
export declare function apply(ctx: Context, config?: unknown): void;
