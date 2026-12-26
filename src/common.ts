import path from "path";
import * as core from "@actions/core";

type SummaryTableRow = Parameters<typeof core.summary.addTable>[0][number];

type Version = [number,number,number];

export enum AgeUnit {
    Seconds = "s",
    Days = "d",
    Job = "job"
}

export function getJobDurationInSeconds() : number  {
    const startTime = Number.parseInt(core.getState("startTimestamp"));
    return Math.floor((Date.now() - startTime) * 0.001);
}

export function parseEvictAgeParameter(age: string): [number | null, AgeUnit] {
    const expr = /([0-9]+)([sd])|job/
    const result = age.match(expr);
    if (result) {
        if (result[0] !== "job") {
            return [Number.parseInt(result[1]), result[2] as AgeUnit];
        } else {
            return [null, AgeUnit.Job];
        }
    }

    throw new Error(`age parameter ${age} was not valid`);
}

/**
 * Parse the output of ccache --version to extract the semantic version components
 * @param ccacheOutput
 */
export function parseCCacheVersion(ccacheOutput: string) : Version | null {
    const firstLine = ccacheOutput.split("\n", 1)[0];
    // short version of https://semver.org/#is-there-a-suggested-regular-expression-regex-to-check-a-semver-string
    const semver = /(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)/;
    const result = firstLine.match(semver);

    if (!result) {
        return null;
    }

    if (result.length != 4) {
        return null;
    }

    return [Number.parseInt(result[1]), Number.parseInt(result[2]), Number.parseInt(result[3])];
}

export function formatStatsAsTable(statsJson: string) : SummaryTableRow[] | null {
    const stats = JSON.parse(statsJson);
    if (stats === undefined) {
        return null;
    }
    // @ts-ignore
    const hits = stats["direct_cache_hit"] + stats["preprocessed_cache_hit"];
    const misses = stats["cache_miss"];
    const total = hits + misses;
    return [
        [{data: "Cache hits", header: true}, `${hits} / ${total}`, `${((hits / total) * 100).toPrecision(3)}%`]
    ];
}

/**
 * Compare two outputs of ccache --print-stats, the first taken right after "ccache -z".
 * Returns true only if the job had hits, no misses, and wrote nothing. Anything unclear counts as changed:
 *  - local_storage_write also counts manifests written after a preprocessed hit. ccache reports it since 4.7.
 *  - stats_zeroed_timestamp differs if the statistics were reset again by the workflow.
 *  - the number of files and the size differ if files were removed.
 */
export function isCacheUnchanged(statsBefore: string, statsAfter: string): boolean {
    const parse = (stats: string) => new Map(
        [...stats.matchAll(/^(\w+)\t(\d+)\r?$/gm)].map(m => [m[1], Number.parseInt(m[2])])
    );
    const before = parse(statsBefore);
    const after = parse(statsAfter);

    const isSame = (name: string) => after.has(name) && after.get(name) === before.get(name);
    const hits = (after.get("direct_cache_hit") ?? 0) + (after.get("preprocessed_cache_hit") ?? 0);

    return hits > 0
        && after.get("cache_miss") === 0
        && after.get("local_storage_write") === 0
        && ["stats_zeroed_timestamp", "files_in_cache", "cache_size_kibibyte"].every(isSame);
}

export function cacheDir(ccacheVariant: string): string {
    const ghWorkSpace = process.env.GITHUB_WORKSPACE || "unreachable, make ncc happy";
    if (ccacheVariant === "ccache") {
        return process.env.CCACHE_DIR || path.join(ghWorkSpace, ".ccache");
    } else if (ccacheVariant === "sccache") {
        return process.env.SCCACHE_DIR || path.join(ghWorkSpace, ".sccache");
    }
    throw Error("Unknown ccache variant: " + ccacheVariant);
}

/**
 * sccache only accepts a number with an optional K, M, G or T suffix.
 */
export function toSccacheSize(size: string): string {
    const match = size.trim().match(/^(\d+)\s*([kmgt])i?b?$/i);
    return match ? `${match[1]}${match[2].toUpperCase()}` : size.trim();
}
