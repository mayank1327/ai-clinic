import { createHmac } from "node:crypto";
import type { SourceFile } from "./intake";

export function createProtector(secret = process.env.PSEUDONYM_KEY) {
  if (!secret || !/^[a-f0-9]{64}$/i.test(secret)) {
    throw new Error("PSEUDONYM_KEY must contain 32 hex-encoded bytes.");
  }
  const key = Buffer.from(secret, "hex");

  function digest(namespace: string, value: string) {
    return createHmac("sha256", key).update(namespace).update("\0").update(value).digest();
  }

  return {
    reference(kind: "patient" | "encounter" | "payer", raw: string) {
      const id = raw.trim();
      if (!id || /^null$/i.test(id) || /[\x00-\x1f\x7f\uFFFD]/.test(raw)) return null;
      return digest(kind, id);
    },
    fingerprint(file: SourceFile, fields: Record<string, string>) {
      const original = Object.keys(fields).sort().map(name => [name, fields[name]]);
      return digest(file, JSON.stringify(original));
    },
  };
}
