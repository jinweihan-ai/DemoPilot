import { describe, expect, it } from "vitest";
import { elapsedMs, isSameOrigin, scrubUrl } from "./utils.js";

describe("scrubUrl", () => {
  it("preserves URLs with no query string", () => {
    expect(scrubUrl("https://app.example.com/dashboard")).toBe(
      "https://app.example.com/dashboard",
    );
  });

  it("strips ?token= query param", () => {
    expect(scrubUrl("https://app.example.com/login?token=abc123")).toBe(
      "https://app.example.com/login",
    );
  });

  it("strips ?session= query param", () => {
    expect(scrubUrl("https://app.example.com/?session=xyz")).toBe(
      "https://app.example.com/",
    );
  });

  it("strips ?api_key=, ?api-key=, ?apikey=", () => {
    expect(scrubUrl("https://api.example.com/?api_key=secret")).toBe(
      "https://api.example.com/",
    );
    expect(scrubUrl("https://api.example.com/?api-key=secret")).toBe(
      "https://api.example.com/",
    );
    expect(scrubUrl("https://api.example.com/?apikey=secret")).toBe(
      "https://api.example.com/",
    );
  });

  it("strips ?access_token= and ?refresh_token=", () => {
    expect(
      scrubUrl("https://app.example.com/?access_token=a&refresh_token=b"),
    ).toBe("https://app.example.com/");
  });

  it("preserves non-secret query params alongside scrubbing secrets", () => {
    expect(
      scrubUrl("https://app.example.com/search?q=hello&token=abc&page=2"),
    ).toBe("https://app.example.com/search?q=hello&page=2");
  });

  it("is case-insensitive for secret param names", () => {
    expect(scrubUrl("https://app.example.com/?TOKEN=abc")).toBe(
      "https://app.example.com/",
    );
    expect(scrubUrl("https://app.example.com/?ApiKey=abc")).toBe(
      "https://app.example.com/",
    );
  });

  it("does not touch URL fragments (known v1 limitation)", () => {
    // OAuth callbacks via fragment are deferred per CEO plan open question 5.
    expect(
      scrubUrl("https://app.example.com/callback#access_token=leak"),
    ).toBe("https://app.example.com/callback#access_token=leak");
  });

  it("returns malformed URLs unchanged", () => {
    expect(scrubUrl("not a url")).toBe("not a url");
    expect(scrubUrl("")).toBe("");
  });

  it("preserves path and port", () => {
    expect(
      scrubUrl("https://localhost:3000/api/v1/users?token=secret&id=42"),
    ).toBe("https://localhost:3000/api/v1/users?id=42");
  });
});

describe("isSameOrigin", () => {
  it("matches identical origins", () => {
    expect(
      isSameOrigin(
        "https://app.example.com/a",
        "https://app.example.com/b?x=1",
      ),
    ).toBe(true);
  });

  it("differs on hostname", () => {
    expect(
      isSameOrigin("https://app.example.com/", "https://api.example.com/"),
    ).toBe(false);
  });

  it("differs on port", () => {
    expect(
      isSameOrigin("https://example.com:443/", "https://example.com:8443/"),
    ).toBe(false);
  });

  it("differs on protocol", () => {
    expect(
      isSameOrigin("http://example.com/", "https://example.com/"),
    ).toBe(false);
  });

  it("returns false on unparseable URLs", () => {
    expect(isSameOrigin("not a url", "https://example.com/")).toBe(false);
  });
});

describe("elapsedMs", () => {
  it("returns 0 when no previous timestamp", () => {
    expect(elapsedMs(null, 1000)).toBe(0);
  });

  it("returns positive delta", () => {
    expect(elapsedMs(1000, 1500)).toBe(500);
  });

  it("clamps negative deltas (clock skew) to 0", () => {
    expect(elapsedMs(2000, 1000)).toBe(0);
  });

  it("rounds fractional milliseconds", () => {
    expect(elapsedMs(1000, 1500.7)).toBe(501);
  });
});
