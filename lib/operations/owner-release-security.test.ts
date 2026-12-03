import { afterEach, describe, expect, it, vi } from "vitest";
import { createOwnerPasskey } from "@/lib/auth/webauthn-browser";
import { authorizedEvidence, normalizeEvidence, safeOperationalLink } from "./evidence";
import { actionableInbox, isOwnerInputQuestion } from "./inbox";
import { operationalFooter } from "./footer";
import type { NormalizedEvidence, OperationScope, OwnerInboxItem } from "./contracts";

const scope: OperationScope = { userId: "owner-a", portfolioId: "portfolio-a", companyId: "company-a", environment: "staging" };
const observedAt = "2026-01-01T00:00:00.000Z";
const now = Date.parse("2026-01-01T01:00:00.000Z");
const freshUntil = "2026-01-01T02:00:00.000Z";
function evidence(overrides: Partial<Omit<NormalizedEvidence, "contentHash">> = {}) {
  return normalizeEvidence({
    evidenceId: "evidence-a", portfolioId: scope.portfolioId, companyId: scope.companyId,
    environment: scope.environment, topic: "deployment", sourceType: "fixture", sourceRef: "fixture-a",
    observedAt, freshUntil, sensitivity: "internal", summary: "Deployment check",
    facts: { count: 2, credential: "fixture-only" }, confidence: 0.9,
    authorization: { connectionId: "connection-a", resourceId: "resource-a", grantedUserIds: [scope.userId], provenanceRef: "fixture", authorizedAt: observedAt },
    ...overrides
  });
}
function inbox(overrides: Partial<OwnerInboxItem> = {}): OwnerInboxItem {
  return { ...scope, id: "item-a", objectType: "decision", objectId: "decision-a", kind: "approval",
    state: "open", summary: "Review decision", urgency: 0.8, impact: 0.8, confidence: 0.9,
    createdAt: observedAt, updatedAt: observedAt, sensitivity: "internal", nextAction: { label: "Review", href: "/decisions/a" }, ...overrides };
}

describe("owner evidence and attention boundaries", () => {
  it("rejects malformed, encoded traversal and external credential-bearing links", () => {
    for (const value of [undefined, "//evil.example/a", "/%2foutside", "/a/%2e%2e/b", "/%ZZ", "not a url", "http://github.com/a", "https://github.com/a?token=x", "https://github.com/a#x", "https://other.example/a"]) {
      expect(safeOperationalLink(value)).toBeUndefined();
    }
    expect(safeOperationalLink("/")).toBe("/");
    expect(safeOperationalLink("/decisions/a")).toBe("/decisions/a");
    expect(safeOperationalLink("https://github.com/a/b")).toBe("https://github.com/a/b");
  });

  it("filters unauthorized, stale, future, tampered and malformed evidence without leaking metadata", () => {
    const valid = evidence({ providerMetadata: { internal: "fixture-only" } });
    expect(valid.facts).toEqual({ count: 2 });
    expect(valid.providerMetadata).toBeUndefined();
    const candidates = [valid, { ...valid, summary: "changed" }, { ...valid, confidence: -1 },
      evidence({ companyId: "other-company" }), evidence({ sensitivity: "sensitive" }),
      evidence({ freshUntil: "2026-01-01T00:30:00.000Z" }),
      evidence({ observedAt: "2026-01-01T01:30:00.000Z" }),
      evidence({ authorization: { ...valid.authorization, grantedUserIds: ["other-owner"] } }),
      evidence({ topic: "other" })];
    expect(authorizedEvidence(candidates, scope, "deployment", ["internal"], now, ["resource-a"])).toEqual([valid]);
    expect(authorizedEvidence([valid], { ...scope, resourceId: "other" }, "health", ["internal"], now)).toEqual([]);
    expect(authorizedEvidence([valid], scope, "health", ["internal"], now, ["other"])).toEqual([]);
    expect(operationalFooter([valid, evidence({ sensitivity: "sensitive" })], { deepLink: "https://other.example" })).toMatchObject({ evidenceCount: 1, confidence: 0.9, freshness: observedAt, deepLink: undefined });
    expect(operationalFooter([], { missing: ["Check connection"], nextDecision: "Review" })).toMatchObject({ evidenceCount: 0, missing: ["Check connection"], nextDecision: "Review" });
  });

  it("deduplicates open owner decisions and excludes invalid or low-confidence attention", () => {
    const current = inbox({ summary: "Latest", updatedAt: "2026-01-01T00:30:00.000Z" });
    const result = actionableInbox([inbox(), current, inbox({ objectId: "other", state: "resolved" }),
      inbox({ objectId: "unsafe", nextAction: { label: "Open", href: "//evil.example" } }),
      inbox({ objectId: "recommend", kind: "recommendation", confidence: 0.5 }),
      inbox({ objectId: "invalid", urgency: -1 }), inbox({ userId: "other-owner" })], scope, now);
    expect(result).toHaveLength(1);
    expect(result[0].summary).toBe("Latest");
    expect(isOwnerInputQuestion("What needs my approval?")).toBe(true);
    expect(isOwnerInputQuestion("Show recent deployments")).toBe(false);
  });
});

class Attestation {
  clientDataJSON = Uint8Array.from([1, 2]).buffer;
  attestationObject = Uint8Array.from([251, 255]).buffer;
  getTransports() { return ["internal"]; }
}
class Credential {
  id = "credential-a";
  rawId = Uint8Array.from([3, 4]).buffer;
  authenticatorAttachment = "platform";
  constructor(readonly response: unknown) {}
  getClientExtensionResults() { return {}; }
}
const options = { challenge: "AQI", user: { id: "AwQ", name: "owner", displayName: "Owner" } };
function setup(create = vi.fn().mockResolvedValue(new Credential(new Attestation()))) {
  vi.stubGlobal("window", { PublicKeyCredential: Credential });
  vi.stubGlobal("PublicKeyCredential", Credential);
  vi.stubGlobal("AuthenticatorAttestationResponse", Attestation);
  vi.stubGlobal("navigator", { credentials: { create } });
  return create;
}
afterEach(() => vi.unstubAllGlobals());
describe("owner enrollment browser boundary", () => {
  it("sends the enrollment challenge and serializes the native attestation for completion", async () => {
    const create = setup();
    const fetcher = vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true, data: options }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true, data: { userId: "owner-a" } }) });
    vi.stubGlobal("fetch", fetcher);
    await expect(createOwnerPasskey("fixture")).resolves.toEqual({ userId: "owner-a" });
    expect(fetcher.mock.calls[0][0]).toBe("/api/control/auth/enrollment/begin");
    expect(new Uint8Array(create.mock.calls[0][0].publicKey.challenge)).toEqual(Uint8Array.from([1, 2]));
    expect(new Uint8Array(create.mock.calls[0][0].publicKey.user.id)).toEqual(Uint8Array.from([3, 4]));
    expect(fetcher.mock.calls[1][0]).toBe("/api/control/auth/enrollment/complete");
    expect(JSON.parse(fetcher.mock.calls[1][1].body)).toMatchObject({ token: "fixture", credential: {
      id: "credential-a", rawId: "AwQ", type: "public-key", response: { clientDataJSON: "AQI", attestationObject: "-_8", transports: ["internal"] }
    } });
  });
  it("does not complete enrollment when unsupported, rejected or cancelled", async () => {
    vi.stubGlobal("window", {});
    await expect(createOwnerPasskey("fixture")).rejects.toThrow(/does not support/);
    const create = setup(vi.fn().mockResolvedValue(null));
    const fetcher = vi.fn().mockResolvedValueOnce({ ok: false, json: async () => ({ ok: false, error: { message: "Denied" } }) });
    vi.stubGlobal("fetch", fetcher);
    await expect(createOwnerPasskey("fixture")).rejects.toThrow("Denied");
    expect(create).not.toHaveBeenCalled();
    fetcher.mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true, data: options }) });
    await expect(createOwnerPasskey("fixture")).rejects.toThrow(/cancelled or unavailable/);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});
