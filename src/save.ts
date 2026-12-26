import * as core from "@actions/core";
import * as cache from "@actions/cache";
import * as exec from "@actions/exec";
import * as common from "./common";
import {AgeUnit} from "./common";


async function ccacheIsEmpty(ccacheVariant : string, ccacheKnowsVerbosityFlag : boolean) : Promise<boolean> {
  if (ccacheVariant === "ccache") {
    if (ccacheKnowsVerbosityFlag) {
      return !!(await getExecShellOutput("ccache -s -v")).stdout.match(/Files:.+\b0\b/);
    } else {
      return !!(await getExecShellOutput("ccache -s")).stdout.match(/files in cache.+\b0\b/)
    }
  } else {
    return !!(await getExecShellOutput("sccache -s")).stdout.match(/Cache size.+\b0 bytes/);
  }
}

async function getVerbosity(verbositySetting : string) : Promise<string> {
  switch (verbositySetting) {
    case '0':
      return '';

    case '1':
      return ' -v';

    case '2':
      return ' -vv';

    default:
      core.warning(`Invalid value "${verbositySetting}" of "verbose" option ignored.`);
      return '';
  }
}

function getExecShellOutput(cmd : string) : Promise<exec.ExecOutput> {
  return exec.getExecOutput("sh", ["-xc", cmd], {silent: true});
}

/**
 * Get if ccache supports output of stats in JSON format (from 4.10)
 * @param ccacheVariant
 */
async function hasJsonStats(ccacheVariant: string) : Promise<boolean> {

  if (ccacheVariant !== "ccache") {
    return false;
  }
  const result = await exec.getExecOutput(`${ccacheVariant} --version`)
  if (result.exitCode != 0) {
    return false
  }
  const version = common.parseCCacheVersion(result.stdout);
  return version != null && version[0] >= 4 && version[1] >= 10;
}

export async function evictOldFiles(age : number, unit : common.AgeUnit) : Promise<void> {
  try {
    await exec.exec(`ccache --evict-older-than ${age}${unit}`);
  }
  catch (error) {
    core.warning(`Error occurred evicting old cache files: ${error}`);
  }
}

/**
 * Get if the next job can restore the same content without a new save.
 */
async function restoredCacheIsUnchanged(ccacheVariant : string, primaryKey : string, paths : string[]) : Promise<boolean> {
  const restoredKey = core.getState("restoredKey");
  if (ccacheVariant !== "ccache" || core.getState("evictOldFiles") || !restoredKey.startsWith(primaryKey)) {
    return false;
  }
  if (core.getState("useId") !== process.env.CCACHE_ACTION_LAST_USE) {
    return false;
  }

  const stats = await exec.getExecOutput("ccache", ["--print-stats"], {silent: true, ignoreReturnCode: true});
  if (!common.isCacheUnchanged(core.getState("restoredStats"), stats.stdout)) {
    return false;
  }

  // Some workflows delete the restored cache before this step, and GitHub may have evicted it.
  return await cache.restoreCache(paths, restoredKey, [], {lookupOnly: true}) === restoredKey;
}

async function run(earlyExit : boolean | undefined) : Promise<void> {
  try {
    const ccacheVariant = core.getState("ccacheVariant");
    const primaryKey = core.getState("primaryKey");
    if (!ccacheVariant || !primaryKey) {
      core.notice("ccache setup failed, skipping saving.");
      return;
    }

    // Some versions of ccache do not support --verbose
    const ccacheKnowsVerbosityFlag = !!(await getExecShellOutput(`${ccacheVariant} --help`)).stdout.includes("--verbose");

    core.startGroup(`${ccacheVariant} stats`);
    const verbosity = ccacheKnowsVerbosityFlag ? await getVerbosity(core.getInput("verbose")) : '';
    await exec.exec(`${ccacheVariant} -s${verbosity}`);

    const jobSummaryTitle = core.getInput("job-summary");
    if (jobSummaryTitle.length !== 0 && await hasJsonStats(ccacheVariant)) {
      const jsonStats =
          await exec.getExecOutput(ccacheVariant, ["--print-stats", "--format=json"], {silent: true});
      const formattedStats = common.formatStatsAsTable(jsonStats.stdout)
      if (formattedStats === null) {
        core.warning("Could not parse json stats")
      } else {
        await core.summary
            .addHeading(jobSummaryTitle)
            .addTable(formattedStats)
            .write()
      }
    }

    core.endGroup();

    if (core.getState("shouldSave") !== "true") {
      core.info("Not saving cache because 'save' is set to 'false'.");
      return;
    }

    const evictByAge = core.getState("evictOldFiles");
    if (evictByAge && ccacheVariant === "ccache") {
      const [time, unit] = common.parseEvictAgeParameter(evictByAge)
      if (unit === AgeUnit.Job) {
        const duration = common.getJobDurationInSeconds();
        core.debug(`Evicting cache files older than ${duration} seconds`);
        await evictOldFiles(duration, common.AgeUnit.Seconds);
      }
      else {
        core.debug(`Evicting cache files older than ${time}${unit}`);
        await evictOldFiles(time as number, unit);
      }
    }

    const paths = [common.cacheDir(ccacheVariant)];

    if (await ccacheIsEmpty(ccacheVariant, ccacheKnowsVerbosityFlag)) {
      core.info("Not saving cache because no objects are cached.");
    } else if (await restoredCacheIsUnchanged(ccacheVariant, primaryKey, paths)) {
      core.info(`Not saving cache because nothing changed since "${core.getState("restoredKey")}" was restored.`);
    } else {
      let saveKey = primaryKey;
      if (core.getState("appendTimestamp") == "true") {
        saveKey += new Date().toISOString();
      } else {
        core.debug("Not appending timestamp because 'append-timestamp' is not set to 'true'.");
      }

      core.info(`Save cache using key "${saveKey}".`);
      await cache.saveCache(paths, saveKey);
    }
  } catch (error) {
    // A failure to save cache shouldn't prevent the entire CI run from
    // failing, so do not call setFailed() here.
    core.warning(`Saving cache failed: ${error}`);
  }

  // Since we are not using http requests after this
  // we can safely exit early
  if (earlyExit) {
    process.exit(0);
  }
}

run(true);

export default run;
