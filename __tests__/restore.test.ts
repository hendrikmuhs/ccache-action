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
const mockGetBooleanInput = jest.fn<(name: string) => boolean>().mockReturnValue(false);
const mockWarning = jest.fn<(msg: string) => void>();
const mockWhich = jest.fn<(tool: string, check?: boolean) => Promise<string>>();

jest.unstable_mockModule("process", () => ({
  env: { USERPROFILE: testProfile },
}));
jest.unstable_mockModule("@actions/core", () => ({
  addPath: mockAddPath,
  getInput: jest.fn().mockReturnValue(""),
  getBooleanInput: mockGetBooleanInput,
  saveState: jest.fn(),
  setFailed: jest.fn(),
  startGroup: jest.fn(),
  warning: mockWarning,
}));
jest.unstable_mockModule("@actions/exec", () => ({ exec: mockExec }));
jest.unstable_mockModule("@actions/io", () => ({ which: mockWhich }));
jest.unstable_mockModule("@actions/cache", () => ({}));

const { ARCH, INSTALL_METHOD, Package, PLATFORM, VARIANT } = await import("../src/restore");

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

function makeLinuxCcachePackage() {
  return new Package(VARIANT.CCACHE, ARCH.X86_64, PLATFORM.LINUX, {
    url: "https://github.com/ccache/ccache/releases/download/v4.13.6/ccache-4.13.6-linux-x86_64-musl-static.tar.xz",
    sha256: crypto.createHash("sha256").update(replacementBinary).digest("hex"),
    dir: "ccache-4.13.6-linux-x86_64-musl-static",
    artifact: "ccache-4.13.6-linux-x86_64-musl-static.tar.xz",
  });
}

describe("package manager installation", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    mockExec.mockReset();
    mockGetBooleanInput.mockReset().mockReturnValue(false);
    mockWarning.mockReset();
    mockWhich.mockReset();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  test("retries transient package manager failures before falling back", async () => {
    const pkg = makeLinuxCcachePackage();
    let installed = false;
    let aptAttempts = 0;

    mockWhich.mockImplementation(async (tool: string) => {
      if (tool === "apt-get") return "/usr/bin/apt-get";
      if (tool === "ccache") return installed ? "/usr/bin/ccache" : "";
      return "";
    });

    mockExec.mockImplementation(async (_cmd: unknown, args: unknown) => {
      const cmdLine = Array.isArray(args) ? args.join(" ") : "";
      if (cmdLine.includes("apt-get install")) {
        aptAttempts++;
        if (aptAttempts === 1) {
          throw new Error("The process '/usr/bin/sh' failed with exit code 100");
        }
        installed = true;
      }
      return 0;
    });

    const installBinarySpy = jest.spyOn(pkg, "installBinary");

    const promise = pkg.install(INSTALL_METHOD.DETECT);
    await jest.runAllTimersAsync();
    await promise;

    expect(aptAttempts).toBe(2);
    expect(installBinarySpy).not.toHaveBeenCalled();
    expect(mockWarning).toHaveBeenCalledTimes(1);
  });

  test("falls back to binary installation when apt-get fails persistently", async () => {
    const pkg = makeLinuxCcachePackage();
    let installed = false;
    let aptAttempts = 0;

    mockWhich.mockImplementation(async (tool: string) => {
      if (tool === "apt-get") return "/usr/bin/apt-get";
      if (tool === "ccache") return installed ? "/usr/local/bin/ccache" : "";
      return "";
    });

    mockExec.mockImplementation(async (_cmd: unknown, args: unknown) => {
      const cmdLine = Array.isArray(args) ? args.join(" ") : "";
      if (cmdLine.includes("apt-get install")) {
        aptAttempts++;
        throw new Error("The process '/usr/bin/sh' failed with exit code 100");
      }
      return 0;
    });

    const installBinarySpy = jest.spyOn(pkg, "installBinary").mockImplementation(async () => {
      installed = true;
    });

    const promise = pkg.install(INSTALL_METHOD.DETECT);
    await jest.runAllTimersAsync();
    await promise;

    expect(aptAttempts).toBe(3);
    expect(installBinarySpy).toHaveBeenCalledTimes(1);
    expect(mockWarning).toHaveBeenCalledWith(expect.stringContaining("Falling back to binary installation."));
  });

  test("falls back to binary installation when no Linux package manager is present", async () => {
    const pkg = makeLinuxCcachePackage();
    let installed = false;

    mockWhich.mockImplementation(async (tool: string) => {
      if (tool === "ccache") return installed ? "/usr/local/bin/ccache" : "";
      return "";
    });

    const installBinarySpy = jest.spyOn(pkg, "installBinary").mockImplementation(async () => {
      installed = true;
    });

    await pkg.install(INSTALL_METHOD.DETECT);

    expect(mockExec).not.toHaveBeenCalled();
    expect(installBinarySpy).toHaveBeenCalledTimes(1);
  });

  test("propagates error when both package manager and binary fallback fail", async () => {
    const pkg = makeLinuxCcachePackage();

    mockWhich.mockImplementation(async (tool: string) => {
      if (tool === "apt-get") return "/usr/bin/apt-get";
      return "";
    });

    mockExec.mockRejectedValue(new Error("The process '/usr/bin/sh' failed with exit code 100"));
    jest.spyOn(pkg, "installBinary").mockRejectedValue(new Error("binary download failed"));

    const assertion = expect(pkg.install(INSTALL_METHOD.DETECT)).rejects.toThrow("binary download failed");
    await jest.runAllTimersAsync();
    await assertion;
  });

  test("retries dnf epel-release pre-install and falls back to binary on persistent failure", async () => {
    const pkg = makeLinuxCcachePackage();
    let installed = false;
    let epelAttempts = 0;

    mockWhich.mockImplementation(async (tool: string) => {
      if (tool === "dnf") return "/usr/bin/dnf";
      if (tool === "ccache") return installed ? "/usr/local/bin/ccache" : "";
      return "";
    });

    mockExec.mockImplementation(async (_cmd: unknown, args: unknown) => {
      const cmdLine = Array.isArray(args) ? args.join(" ") : "";
      if (cmdLine.includes("epel-release")) {
        epelAttempts++;
        throw new Error("The process '/usr/bin/sh' failed with exit code 1");
      }
      return 0;
    });

    const installBinarySpy = jest.spyOn(pkg, "installBinary").mockImplementation(async () => {
      installed = true;
    });

    const promise = pkg.install(INSTALL_METHOD.DETECT);
    await jest.runAllTimersAsync();
    await promise;

    expect(epelAttempts).toBe(3);
    expect(installBinarySpy).toHaveBeenCalledTimes(1);
    expect(mockWarning).toHaveBeenCalledWith(expect.stringContaining("Falling back to binary installation."));
  });

  test("runs update-package-index before dnf pre-install and package install", async () => {
    const pkg = makeLinuxCcachePackage();
    let installed = false;
    const executedCommands: string[] = [];

    mockGetBooleanInput.mockImplementation((name: string) => name === "update-package-index");
    mockWhich.mockImplementation(async (tool: string) => {
      if (tool === "dnf") return "/usr/bin/dnf";
      if (tool === "ccache") return installed ? "/usr/bin/ccache" : "";
      return "";
    });

    mockExec.mockImplementation(async (_cmd: unknown, args: unknown) => {
      const cmdLine = Array.isArray(args) ? args[args.length - 1] as string : "";
      executedCommands.push(cmdLine);
      if (cmdLine === "dnf install -y ccache") {
        installed = true;
      }
      return 0;
    });

    const installBinarySpy = jest.spyOn(pkg, "installBinary");

    await pkg.install(INSTALL_METHOD.DETECT);

    expect(executedCommands).toEqual([
      "dnf check-update",
      "dnf install -y epel-release",
      "dnf install -y ccache",
    ]);
    expect(installBinarySpy).not.toHaveBeenCalled();
  });
});