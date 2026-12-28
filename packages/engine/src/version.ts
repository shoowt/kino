/** Versão do KINO. As publicadas no GitHub têm o mesmo número, com um `v` na frente. */
export const VERSION = '0.3.0';

const parts = (version: string): number[] => version.replace(/^v/, '').split('.').map(Number);

export function isNewer(candidate: string, current: string): boolean {
  const [a, b] = [parts(candidate), parts(current)];
  if (a.length !== 3 || a.some((n) => !Number.isSafeInteger(n) || n < 0)) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! > (b[i] ?? 0);
  return false;
}
