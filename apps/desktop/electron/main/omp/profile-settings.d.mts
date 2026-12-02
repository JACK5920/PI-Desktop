export type OmpWorktreeExitPolicy = "keep" | "ask" | "remove" | "force";

export type OmpToolInterceptorRule = {
  path?: string;
  paths?: string[];
  pathPrefix?: string;
  pathPrefixes?: string[];
  rules?: OmpToolInterceptorRule[];
  values?: OmpToolInterceptorRule[];
  items?: OmpToolInterceptorRule[];
  tools?: string[];
  message?: string;
  pattern?: string;
  question?: string;
  flags?: string;
  threshold?: number;
  suggestedTool?: string;
  whenPolicy?: "prompt" | "allow";
};

export type OmpProfileSettings = {
  defaultThinkingLevel: "auto" | "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | null;
  worktreeOnExit: OmpWorktreeExitPolicy | null;
  toolInterceptorEnabled: boolean | null;
  toolInterceptorRules: OmpToolInterceptorRule[] | null;
  configPath: string;
};

export function readOmpProfileSettings(profileDir: string): Promise<OmpProfileSettings>;
export function writeOmpProfileSettings(profileDir: string, input: {
  defaultThinkingLevel?: unknown;
  worktreeOnExit?: unknown;
  toolInterceptorEnabled?: unknown;
  toolInterceptorRules?: unknown;
}): Promise<OmpProfileSettings>;
export function ompProfileConfigPath(profileDir: string): string;
