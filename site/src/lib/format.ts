const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const ugnotFormatter = new Intl.NumberFormat("en-US", {
  minimumFractionDigits: 3,
  maximumFractionDigits: 6,
});

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export function base64ToBytes(encoded: string): Uint8Array {
  const binary = atob(encoded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function utf8ToBase64(text: string): string {
  return bytesToBase64(textEncoder.encode(text));
}

export function base64ToUtf8(encoded: string): string {
  return textDecoder.decode(base64ToBytes(encoded));
}

export function formatGnot(ugnot: bigint): string {
  const whole = ugnot / 1_000_000n;
  const frac = ugnot % 1_000_000n;
  return ugnotFormatter.format(Number(whole) + Number(frac) / 1_000_000);
}
