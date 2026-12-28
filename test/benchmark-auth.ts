export const benchmarkPrefix = 'benchmark.';

export function benchmarkToken(benchmarkSecret: string) {
  return benchmarkPrefix + benchmarkSecret;
}

export function compatibleOwnerToken(ownerToken: string | undefined, benchmarkSecret?: string) {
  return !!ownerToken?.trim() && !ownerToken.startsWith(benchmarkPrefix) && ownerToken !== benchmarkSecret;
}
