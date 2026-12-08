import { chmodSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { writeAtomic } from "./control-files.js";
import { botsDir, soulPath } from "./paths.js";

export function readSoul(home: string, pubkey: string): string {
  try {
    return readFileSync(soulPath(home, pubkey), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

export function writeSoul(home: string, pubkey: string, instructions: string): void {
  const path = soulPath(home, pubkey);
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(botsDir(home), 0o700);
  chmodSync(dir, 0o700);
  writeAtomic(path, instructions, 0o600);
  chmodSync(path, 0o600);
}
