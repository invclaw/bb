import { describe, expect, it } from "vitest";
import { __authTesting } from "./auth.js";

describe("CodeBuddy ACP auth helpers", () => {
  it("requires an active token in _codebuddy.ai/getUserInfo to treat the session as authenticated", () => {
    expect(__authTesting.parseCodeBuddyUserInfo({})).toEqual({
      authenticated: false,
      accountLabel: null,
    });
    expect(
      __authTesting.parseCodeBuddyUserInfo({
        userInfo: {
          userId: "u-1",
          enterpriseName: "Tencent",
        },
      }),
    ).toEqual({
      authenticated: false,
      accountLabel: null,
    });
    expect(
      __authTesting.parseCodeBuddyUserInfo({
        userInfo: {
          userId: "u-1",
          userNickname: "maurice",
          enterpriseName: "Tencent",
          accessToken: "tok_live",
        },
      }),
    ).toEqual({
      authenticated: true,
      accountLabel: "maurice",
    });
    expect(
      __authTesting.parseCodeBuddyUserInfo({
        userInfo: {
          userId: "u-1",
          userName: "",
          enterpriseName: "Tencent",
          token: "tok_live",
        },
      }),
    ).toEqual({
      authenticated: true,
      accountLabel: "Tencent",
    });
  });

  it("extracts authUrl from _codebuddy.ai/authUrl notifications and ignores unrelated notifications", () => {
    expect(
      __authTesting.extractAuthUrlFromNotification("_codebuddy.ai/authUrl", {
        authUrl: "https://example.com/login?code=1",
        provider: "iOA",
      }),
    ).toBe("https://example.com/login?code=1");
    expect(
      __authTesting.extractAuthUrlFromNotification("_codebuddy.ai/authUrl", {
        authUrl: "not-a-url",
      }),
    ).toBeNull();
    expect(
      __authTesting.extractAuthUrlFromNotification("session/update", {
        authUrl: "https://example.com/login",
      }),
    ).toBeNull();
  });

  it("extracts account label from CodeBuddy authenticate result metadata", () => {
    expect(
      __authTesting.extractAuthenticatedAccountLabel({
        _meta: {
          "codebuddy.ai/userinfo": {
            userNickname: "alice",
            enterpriseName: "Acme",
          },
        },
      }),
    ).toBe("alice");
    expect(__authTesting.extractAuthenticatedAccountLabel({})).toBeNull();
  });

  it("sets BROWSER=true for codebuddy only when suppressBrowserOpen is enabled and BROWSER is unset", () => {
    expect(
      __authTesting.buildAuthLaunchEnv({
        dialectId: "codebuddy",
        suppressBrowserOpen: true,
        env: { FOO: "bar" },
      }),
    ).toEqual({
      FOO: "bar",
      ...(process.platform === "win32" ? {} : { BROWSER: "true" }),
    });
    expect(
      __authTesting.buildAuthLaunchEnv({
        dialectId: "codebuddy",
        suppressBrowserOpen: true,
        env: { BROWSER: "custom-browser" },
      }),
    ).toEqual({
      BROWSER: "custom-browser",
    });
    expect(
      __authTesting.buildAuthLaunchEnv({
        dialectId: "codebuddy",
        suppressBrowserOpen: false,
        env: { FOO: "bar" },
      }),
    ).toEqual({
      FOO: "bar",
    });
    expect(
      __authTesting.buildAuthLaunchEnv({
        dialectId: "other",
        suppressBrowserOpen: true,
        env: { FOO: "bar" },
      }),
    ).toEqual({
      FOO: "bar",
    });
  });
});
