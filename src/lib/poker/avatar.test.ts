import { describe, expect, it } from "vitest";
import { avatarPath, detectImage } from "./avatar";

const pad = (head: number[]) => Uint8Array.from([...head, ...new Array(16).fill(0)]);

describe("detectImage", () => {
  it("recognises JPEG, PNG and WebP by their first bytes", () => {
    expect(detectImage(pad([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(detectImage(pad([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe("image/png");
    const webp = pad([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
    expect(detectImage(webp)).toBe("image/webp");
  });

  it("refuses SVG, GIF, HTML and tiny or empty input", () => {
    const text = (s: string) => new TextEncoder().encode(s.padEnd(20, " "));
    expect(detectImage(text("<svg xmlns='http://www.w3.org/2000/svg'/>"))).toBeNull();
    expect(detectImage(text("<html><script>alert(1)</script>"))).toBeNull();
    expect(detectImage(text("GIF89a"))).toBeNull();
    expect(detectImage(new Uint8Array(0))).toBeNull();
    expect(detectImage(Uint8Array.from([0xff, 0xd8, 0xff]))).toBeNull();
  });

  it("does not take a RIFF container that is not WebP", () => {
    expect(detectImage(pad([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x41, 0x56, 0x45]))).toBeNull();
  });
});

describe("avatarPath", () => {
  it("encodes the id and adds the version only when known", () => {
    expect(avatarPath("u-1")).toBe("/api/training/avatar/u-1");
    expect(avatarPath("u-1", "ab12")).toBe("/api/training/avatar/u-1?v=ab12");
  });
});
