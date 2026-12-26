import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, afterEach, beforeEach, describe, expect, jest, test } from "@jest/globals";

const testProfile = fs.mkdtempSync(path.join(os.tmpdir(), "ccache-install-test-"));
const binDir = path.join(testProfile, ".cargo", "bin");
const binPath = path.join(binDir, "sccache.exe");
const previousBinary = Buffer.from("previous binary");
const replacementBinary = Buffer.from("replacement binary");
const mockAddPath = jest.fn<(dir: string) => void>();
const mockExec = jest.fn<(...args: unknown[]) => Promise<number>>();

jest.unstable_mockModule("process", () => ({
  env: { USERPROFILE: testProfile },
}));
jest.unstable_mockModule("@actions/core", () => ({
  addPath: mockAddPath,
  getInput: jest.fn().mockReturnValue(""),
  getBooleanInput: jest.fn().mockReturnValue(false),
  info: jest.fn(),
  saveState: jest.fn(),
  setFailed: jest.fn(),
  startGroup: jest.fn(),
}));
jest.unstable_mockModule("@actions/exec", () => ({ exec: mockExec }));
jest.unstable_mockModule("@actions/cache", () => ({ restoreCache: jest.fn() }));

const core = await import("@actions/core");
const cache = await import("@actions/cache");
const { ARCH, Package, PLATFORM, VARIANT, restore } = await import("../src/restore");

function makePackage() {
  return new Package(VARIANT.SCCACHE, ARCH.X86_64, PLATFORM.WINDOWS, {
    url: "https://example.org/cache.tar.gz",
    sha256: crypto.createHash("sha256").update(replacementBinary).digest("hex"),
    dir: "package",
    artifact: "cache.tar.gz",
  });
}

describe("restored key", () => {
  const previousCcacheDir = process.env.CCACHE_DIR;
  let dir: string;

  beforeEach(() => {
    dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ccache-restore-test-")), "cache");
    process.env.CCACHE_DIR = dir;
    jest.mocked(core.getBooleanInput).mockReturnValue(true);
    jest.mocked(core.saveState).mockClear();
    jest.mocked(cache.restoreCache).mockReset().mockImplementation(async () => {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "restored"), "");
      return "ccache-2026";
    });
  });

  afterEach(() => {
    fs.rmSync(path.dirname(dir), { recursive: true, force: true });
    jest.mocked(core.getBooleanInput).mockReturnValue(false);
    if (previousCcacheDir === undefined) {
      delete process.env.CCACHE_DIR;
    } else {
      process.env.CCACHE_DIR = previousCcacheDir;
    }
  });

  test.each([
    ["is recorded if the cache directory is missing", () => {}, true],
    ["is recorded if the cache directory is empty", () => fs.mkdirSync(dir), true],
    ["is not recorded if the cache directory already has files", () => {
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, "local"), "");
    }, false],
  ])("%s", async (_name, prepare, recorded) => {
    prepare();
    await restore("ccache");
    expect(cache.restoreCache).toHaveBeenCalled();
    const keys = jest.mocked(core.saveState).mock.calls.filter(([name]) => name === "restoredKey");
    expect(keys).toEqual(recorded ? [["restoredKey", "ccache-2026"]] : []);
  });
});

describe("binary installation", () => {
  beforeEach(() => {
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(binPath, previousBinary);
    mockAddPath.mockReset();
    mockExec.mockReset().mockResolvedValue(0);
  });

  afterAll(() => {
    fs.rmSync(testProfile, { recursive: true, force: true });
  });

  test("preserves an existing executable after partial extraction", async () => {
    const pkg = makePackage();
    jest.spyOn(pkg, "downloadAndExtract").mockImplementation(async (_source, destination) => {
      fs.writeFileSync(destination, "");
      throw new Error("invalid archive");
    });

    await expect(pkg.installBinary()).rejects.toThrow("invalid archive");
    expect(fs.readFileSync(binPath)).toEqual(previousBinary);
    expect(fs.readdirSync(binDir)).toEqual(["sccache.exe"]);
    expect(mockAddPath).not.toHaveBeenCalled();
  });

  test("preserves an existing executable after a checksum mismatch", async () => {
    const pkg = makePackage();
    jest.spyOn(pkg, "downloadAndExtract").mockImplementation(async (_source, destination) => {
      fs.writeFileSync(destination, "corrupt binary");
    });

    await expect(pkg.installBinary()).rejects.toThrow("SHA256");
    expect(fs.readFileSync(binPath)).toEqual(previousBinary);
    expect(fs.readdirSync(binDir)).toEqual(["sccache.exe"]);
    expect(mockAddPath).not.toHaveBeenCalled();
  });

  test("publishes a verified replacement before adding its directory to PATH", async () => {
    const pkg = makePackage();
    jest.spyOn(pkg, "downloadAndExtract").mockImplementation(async (_source, destination) => {
      fs.writeFileSync(destination, replacementBinary);
    });
    mockAddPath.mockImplementation(() => {
      expect(fs.readFileSync(binPath)).toEqual(replacementBinary);
    });

    await pkg.installBinary();
    expect(mockExec).toHaveBeenCalledTimes(1);
    expect(mockAddPath).toHaveBeenCalledWith(binDir);
    expect(fs.readdirSync(binDir)).toEqual(["sccache.exe"]);
  });
});