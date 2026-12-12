// Canonical dotted-decimal IPv4 only; do not interpret alternate numeric forms.
function parseIPv4(value: string): number | null {
  if (typeof value !== 'string') return null;
  const parts = value.split('.');
  if (parts.length !== 4) return null;
  let result = 0;
  for (const part of parts) {
    const octet = Number(part);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255 || String(octet) !== part) return null;
    result = ((result << 8) | octet) >>> 0;
  }
  return result;
}

/** Calculate a broadcast address, or reject invalid addresses and netmasks.
 * Interface eligibility remains the responsibility of the discovery callers.
 */
export function ipv4Broadcast(address: string, netmask: string): string | null {
  const ip = parseIPv4(address), mask = parseIPv4(netmask);
  if (ip === null || mask === null) return null;
  const hostBits = (~mask) >>> 0;
  // A contiguous netmask has an inverse consisting solely of low-order ones.
  // The unsigned conversion handles /0, /32 and high-bit addresses.
  if ((hostBits & (hostBits + 1)) !== 0) return null;
  const broadcast = (ip | hostBits) >>> 0;
  return [24, 16, 8, 0].map(shift => (broadcast >>> shift) & 255).join('.');
}
