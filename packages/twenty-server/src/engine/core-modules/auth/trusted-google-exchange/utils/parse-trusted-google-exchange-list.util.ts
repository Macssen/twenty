// Comma-separated config value -> trimmed, lowercased, non-empty entries.
export const parseTrustedGoogleExchangeList = (
  value: string | undefined | null,
): string[] =>
  (value ?? '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0);
