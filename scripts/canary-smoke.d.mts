export interface CanaryCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface CanaryResult {
  origin: string;
  authenticated: boolean;
  passed: boolean;
  checks: CanaryCheck[];
}

export function buildCanaryCliEnv(
  origin: string,
  credentials: string,
  baseEnv?: Record<string, string | undefined>,
): Record<string, string>;

export function runCanary(options: {
  url: string;
  credentials?: string;
  requireAuth?: boolean;
  requireHealth?: boolean;
  fetchImpl?: (
    url: string,
    init?: RequestInit,
  ) => Promise<{
    status: number;
    ok: boolean;
    text(): Promise<string>;
    json(): Promise<unknown>;
  }>;
  cliImpl?: (args: string[], env: Record<string, string>) => Promise<string>;
  localAllowed?: boolean;
}): Promise<CanaryResult>;
