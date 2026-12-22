/**
 * Expand `%NAME%` references the way Windows' `ExpandEnvironmentStrings`
 * does: names are case-insensitive, an unknown name stays as written.
 *
 * Shortcuts keep paths unexpanded — the stock "Windows PowerShell" one has
 * "Start in" `%HOMEDRIVE%%HOMEPATH%`. Explorer expands them before it starts
 * the target; `CreateProcessWithTokenW` takes a working directory literally
 * and fails with "The directory name is invalid" (#229).
 */
export function expandWindowsEnv(
  value: string,
  env: Record<string, string | undefined> = process.env
): string {
  const lookup = new Map<string, string>()
  for (const [name, v] of Object.entries(env)) {
    if (v !== undefined) lookup.set(name.toLowerCase(), v)
  }
  return value.replace(/%([^%]+)%/g, (whole, name: string) => lookup.get(name.toLowerCase()) ?? whole)
}
