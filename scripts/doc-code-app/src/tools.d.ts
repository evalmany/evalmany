export declare function executeTool(
  name: string,
  args: Record<string, unknown>,
  options: { signal: AbortSignal },
): Promise<unknown>;
