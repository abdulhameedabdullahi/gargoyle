import type { FileHandle } from "node:fs/promises";
import { open } from "node:fs/promises";
import { defineHarness, type HarnessHandle } from "@future-agi/omega-sdk";

let shimmed = false;

/**
 * Windows cannot fsync a directory: Node opens it, but FlushFileBuffers fails with EPERM. Omega's local
 * sandbox fsyncs its ownership directory when it creates a workspace, so every agent process fails on
 * Windows. NTFS commits directory entries with its own metadata journal, so on win32 only, an EPERM from
 * fsync on a directory handle is ignored, as libraries such as write-file-atomic do. File fsyncs are untouched.
 */
async function shimDirectoryFsyncOnWindows(): Promise<void> {
  if (shimmed || process.platform !== "win32") return;
  shimmed = true;
  const handle = await open(process.execPath, "r");
  const proto = Object.getPrototypeOf(handle) as FileHandle;
  await handle.close();

  const sync = proto.sync;
  proto.sync = async function (this: FileHandle) {
    try {
      return await sync.call(this);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EPERM" && (await this.stat()).isDirectory()) return;
      throw error;
    }
  };
}

/** Boot the durable Omega harness for the crew. Its state lives in `rootDir` and survives restarts. */
export async function startHarness(name: string, rootDir: string): Promise<HarnessHandle> {
  await shimDirectoryFsyncOnWindows();
  return defineHarness({ name, rootDir }).start();
}
