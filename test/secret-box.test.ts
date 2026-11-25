import { describe, expect, test } from "bun:test";
import { deriveKey, safeEqual, SecretBox } from "../src/crypto/secret-box.ts";

const master = new Uint8Array(32).fill(1);
const other = new Uint8Array(32).fill(2);

describe("SecretBox", () => {
  test("round-trips a value bound to its context", async () => {
    const box = await SecretBox.create(master);
    const sealed = await box.seal("smtp password", "setting:email.smtpUrl");
    expect(sealed.startsWith("cs1.")).toBeTrue();
    expect(await box.open(sealed, "setting:email.smtpUrl")).toBe(
      "smtp password",
    );
  });

  test("refuses a value moved to another context", async () => {
    const box = await SecretBox.create(master);
    const sealed = await box.seal("secret", "setting:a");
    expect(box.open(sealed, "setting:b")).rejects.toThrow();
  });

  test("refuses tampered ciphertext", async () => {
    const box = await SecretBox.create(master);
    const sealed = await box.seal("secret", "ctx");
    const last = sealed.at(-2) === "A" ? "B" : "A";
    expect(
      box.open(`${sealed.slice(0, -2)}${last}${sealed.at(-1)}`, "ctx"),
    ).rejects.toThrow();
  });

  test("opens values sealed with the previous key during a rotation and flags them for resealing", async () => {
    const before = await SecretBox.create(other);
    const sealed = await before.seal("secret", "ctx");
    const rotated = await SecretBox.create(master, other);
    expect(await rotated.open(sealed, "ctx")).toBe("secret");
    expect(rotated.needsReseal(sealed)).toBeTrue();
    expect(
      rotated.needsReseal(await rotated.seal("secret", "ctx")),
    ).toBeFalse();
  });

  test("derived keys differ by purpose", async () => {
    const a = await deriveKey(master, "a");
    const b = await deriveKey(master, "b");
    expect(Buffer.from(a).equals(Buffer.from(b))).toBeFalse();
  });

  test("safeEqual compares exactly", () => {
    expect(safeEqual("abc", "abc")).toBeTrue();
    expect(safeEqual("abc", "abd")).toBeFalse();
    expect(safeEqual("abc", "abcd")).toBeFalse();
  });
});
