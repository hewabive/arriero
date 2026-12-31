import { dirname } from "node:path";

export function instanceWorkingDirectory(source: {
  cwd?: string | undefined;
  binaryPath: string;
}): string {
  return source.cwd ?? dirname(source.binaryPath);
}
