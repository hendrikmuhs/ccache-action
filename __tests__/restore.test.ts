import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, beforeEach, describe, expect, jest, test } from "@jest/globals";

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
  saveState: jest.fn(),
  setFailed: jest.fn(),
  startGroup: jest.fn(),
}));
jest.unstable_mockModule("@actions/exec", () => ({ exec: mockExec }));
jest.unstable_mockModule("@actions/cache", () => ({}));

const { ARCH, Package, PLATFORM, VARIANT } = await import("../src/restore");

function makePackage() {
  return new Package(VARIANT.SCCACHE, ARCH.X86_64, PLATFORM.WINDOWS, {
    url: "https://example.org/cache.tar.gz",
    sha256: crypto.createHash("sha256").update(replacementBinary).digest("hex"),
    dir: "package",
    artifact: "cache.tar.gz",
  });
}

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
describe("zip extraction", () => {
  beforeEach(() => {
    mockExec.mockReset().mockResolvedValue(0);
  });

  test("uses the Windows tar on Windows", async () => {
    const pkg = new Package(VARIANT.CCACHE, ARCH.X86_64, PLATFORM.WINDOWS, {
      url: "https://example.org/ccache.zip",
      sha256: "",
      dir: "ccache",
      artifact: "ccache.zip",
    });
    const tar = path.join("C:\\Windows", "System32", "tar.exe");
    mockExec.mockImplementation(async (command, args) => {
      if (command === tar) {
        const tmp = (args as string[])[3];
        fs.mkdirSync(path.join(tmp, "ccache"), { recursive: true });
        fs.writeFileSync(path.join(tmp, "ccache", "ccache.exe"), replacementBinary);
      }
      return 0;
    });
    const destination = path.join(testProfile, "extracted", "ccache.exe");

    await pkg.downloadAndExtract(path.join("ccache", "ccache.exe"), destination);
    expect(mockExec).toHaveBeenCalledWith(tar, ["-xf", expect.stringMatching(/ccache\.zip$/), "-C", expect.any(String)]);
    expect(mockExec.mock.calls.some(([, args]) => (args as string[]).join(" ").includes("unzip"))).toBe(false);
    expect(fs.readFileSync(destination)).toEqual(replacementBinary);
  });
});
