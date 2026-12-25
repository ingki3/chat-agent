import { describe, expect, it } from "vitest";
import { installAddress } from "../src/push.js";

describe("the address in the iPhone guide (설정 → 알림, #401 C7)", () => {
  it("is the one the page is open at over https, and words at home (http)", () => {
    expect(installAddress({ protocol: "https:", host: "chat.app.test" })).toBe("chat.app.test");
    expect(installAddress({ protocol: "http:", host: "localhost:3000" })).toBe("밖에서 쓰는 https 주소");
  });
});
