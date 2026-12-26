import {jest, describe, test, expect, beforeEach} from "@jest/globals";

const mockExec = jest.fn<(...args: unknown[]) => Promise<number>>().mockResolvedValue(0);

jest.unstable_mockModule("@actions/exec", () => ({
    exec: mockExec,
    getExecOutput: jest.fn(),
}));

jest.unstable_mockModule("@actions/cache", () => ({
    saveCache: jest.fn(),
    restoreCache: jest.fn(),
    isFeatureAvailable: jest.fn(),
}));

const summaryMock = {
    addHeading: jest.fn().mockReturnThis(),
    addTable: jest.fn().mockReturnThis(),
    write: jest.fn().mockReturnThis(),
};

jest.unstable_mockModule("@actions/core", () => ({
    exportVariable: jest.fn(),
    setSecret: jest.fn(),
    addPath: jest.fn(),
    getInput: jest.fn(),
    getMultilineInput: jest.fn(),
    getBooleanInput: jest.fn(),
    setOutput: jest.fn(),
    setCommandEcho: jest.fn(),
    setFailed: jest.fn(),
    isDebug: jest.fn(),
    debug: jest.fn(),
    error: jest.fn(),
    warning: jest.fn(),
    notice: jest.fn(),
    info: jest.fn(),
    startGroup: jest.fn(),
    endGroup: jest.fn(),
    group: jest.fn(),
    saveState: jest.fn(),
    getState: jest.fn(),
    getIDToken: jest.fn(),
    summary: summaryMock,
    markdownSummary: summaryMock,
    toPosixPath: jest.fn(),
    toWin32Path: jest.fn(),
    toPlatformPath: jest.fn(),
    platform: {},
}));

const core = await import("@actions/core");
const cache = await import("@actions/cache");
const exec = await import("@actions/exec");
const {AgeUnit} = await import("../src/common");
const save = await import("../src/save");

describe('ccache save', () => {
    beforeEach(() => {
        mockExec.mockClear();
    });

    test('evict old files from the cache by age in seconds', async () => {
        const ageInSeconds = 42;
        await save.evictOldFiles(ageInSeconds, AgeUnit.Seconds);
        expect(mockExec).toHaveBeenCalledWith(`ccache --evict-older-than ${ageInSeconds}s`);
    });

    test('evict old files from the cache by age in days', async () => {
        const ageInDays = 3;
        await save.evictOldFiles(ageInDays, AgeUnit.Days);
        expect(mockExec).toHaveBeenCalledWith(`ccache --evict-older-than ${ageInDays}d`);
    });
});

describe('ccache save after a restore', () => {
    const restoredKey = "ccache-build-2026-01-01T00:00:00.000Z";
    const zeroed = {
        cache_miss: 0,
        cache_size_kibibyte: 160,
        direct_cache_hit: 0,
        files_in_cache: 40,
        local_storage_write: 0,
        preprocessed_cache_hit: 0,
        stats_zeroed_timestamp: 1700000000,
    };
    const onlyHits = {...zeroed, direct_cache_hit: 15, preprocessed_cache_hit: 5};
    const print = (stats: object) => Object.entries(stats).map(([k, v]) => `${k}\t${v}\n`).join("");

    type Job = {state?: Record<string, string>, stats?: string, existingKey?: string};

    async function savedKeys({state = {}, stats = print(onlyHits), existingKey = restoredKey}: Job) {
        const allState: Record<string, string> = {
            ccacheVariant: "ccache",
            primaryKey: "ccache-build-",
            shouldSave: "true",
            appendTimestamp: "true",
            restoredKey,
            restoredStats: print(zeroed),
            useId: "this-use",
            ...state,
        };
        process.env.CCACHE_ACTION_LAST_USE = "this-use";
        jest.mocked(core.getState).mockImplementation(name => allState[name] ?? "");
        jest.mocked(core.getInput).mockReturnValue("");
        jest.mocked(exec.getExecOutput).mockImplementation(async (_cmd, args) => (
            {exitCode: 0, stdout: args?.[0] === "--print-stats" ? stats : "", stderr: ""}
        ));
        jest.mocked(cache.restoreCache).mockReset().mockResolvedValue(existingKey || undefined);
        jest.mocked(cache.saveCache).mockReset().mockResolvedValue(1);
        jest.mocked(core.warning).mockClear();

        await save.default(false);
        expect(core.warning).not.toHaveBeenCalledWith(expect.stringContaining("Saving cache failed"));
        return jest.mocked(cache.saveCache).mock.calls.map(call => call[1]);
    }

    test('skips the save if the job only had hits', async () => {
        expect(await savedKeys({})).toEqual([]);
        expect(cache.restoreCache).toHaveBeenCalledWith(expect.anything(), restoredKey, [], {lookupOnly: true});
    });

    test('skips the save without a timestamp in the key', async () => {
        const state = {primaryKey: "ccache-build", restoredKey: "ccache-build", appendTimestamp: "false"};
        expect(await savedKeys({state, existingKey: "ccache-build"})).toEqual([]);
    });

    test.each<[string, Job]>([
        ["a miss", {stats: print({...onlyHits, cache_miss: 1})}],
        ["no compilation", {stats: print(zeroed)}],
        ["a manifest written after a preprocessed hit", {stats: print({...onlyHits, local_storage_write: 1})}],
        ["statistics that were reset again", {stats: print({...onlyHits, stats_zeroed_timestamp: 1700000060})}],
        ["removed files", {stats: print({...onlyHits, files_in_cache: 39})}],
        ["a smaller cache", {stats: print({...onlyHits, cache_size_kibibyte: 156})}],
        ["a ccache version without write statistics", {stats: print({...onlyHits, local_storage_write: undefined})}],
        ["unreadable statistics", {stats: "ccache: unrecognized option '--print-stats'"}],
        ["no statistics from the restore step", {state: {restoredStats: ""}}],
        ["no restored cache", {state: {restoredKey: ""}}],
        ["a cache restored through another restore key", {state: {restoredKey: "ccache-parent-2026"}, existingKey: "ccache-parent-2026"}],
        ["a restored cache that was deleted during the job", {existingKey: ""}],
        ["a later use of the action in the same job", {state: {useId: "earlier-use"}}],
        ["evict-old-files",{state: {evictOldFiles: "7d"}}],
        ["sccache", {state: {ccacheVariant: "sccache"}}],
    ])('saves after %s', async (_name, job) => {
        expect(await savedKeys(job)).toEqual([expect.stringMatching(/^ccache-build-\d{4}-/)]);
    });
});
