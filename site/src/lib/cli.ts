import help from "@/data/cli-help.json";

/** The `harnesskit-cli-help/1` schema, as emitted by `harnesskit help --json`. */
export type CliFlag = {
  name: string;
  short: string | null;
  type: "boolean" | "string";
  description: string;
  default: string | null;
  multiple: boolean;
  choices: string[] | null;
  valueName: string | null;
};
export type CliArg = { name: string; description: string; required: boolean; variadic: boolean; choices: string[] | null };
export type CliExample = { description: string; command: string };
export type CliCommand = {
  name: string;
  path: string;
  aliases: string[];
  summary: string;
  description: string | null;
  usage: string;
  group: string;
  passthrough?: boolean;
  defaultSubcommand?: string | null;
  args: CliArg[];
  flags: CliFlag[];
  examples: CliExample[];
  subcommands: CliCommand[];
};
export type CliHelp = {
  schema: string;
  name: string;
  version: string;
  usage: string;
  globalFlags: CliFlag[];
  commands: CliCommand[];
  exitCodes: { code: number; meaning: string }[];
  environment: { name: string; description: string }[];
};

export const cli = help as unknown as CliHelp;

export const anchorFor = (path: string) => `cmd-${path.replace(/\s+/g, "-")}`;

export function flagLabel(f: CliFlag): string {
  const long = `--${f.name}${f.type === "string" && f.valueName ? ` <${f.valueName}>` : ""}`;
  return f.short ? `-${f.short}, ${long}` : long;
}

export const GROUP_TITLES: Record<string, string> = {
  project: "Project",
  runs: "Runs",
  repo: "Repository",
  meta: "Meta",
};
