import { afterEach, describe, expect, it, vi } from "vitest"
import { isValidPlatformContextResolutionResponse } from "../src/baobab/contracts/platform-context"
import type { ControlPlaneClient } from "../src/baobab/control-plane/client"
import {
  ControlPlaneWorkloadTenantVerifier,
  TenantAttestationError,
  getWorkloadTenantVerifier,
  resetWorkloadTenantVerifierForTests,
} from "../src/baobab/control-plane/workload-tenant-verifier"
import type { WorkloadTokenProvider } from "../src/baobab/control-plane/workload-token"

const fakeTokenProvider = (accessToken = "workload-token"): WorkloadTokenProvider => ({
  getAccessToken: vi.fn().mockResolvedValue(accessToken),
})

const fakeControlPlaneClient = (
  resolvePlatformContext: ControlPlaneClient["resolvePlatformContext"],
): ControlPlaneClient => ({
  resolveContext: vi.fn(),
  getMarket: vi.fn(),
  resolveMapping: vi.fn(),
  resolveStoredContext: vi.fn(),
  resolvePlatformContext,
})

describe("ControlPlaneWorkloadTenantVerifier", () => {
  it("accepts CP's generic Organisation echo without inventing an exact-kind attestation", () => {
    const generic = {
      context_id: "0199a1b2-c3d4-7e8f-9a0b-1c2d3e4f5a6b",
      tenant_id: "tn_example01",
      resolved_at: "2026-10-27T06:00:00Z",
      organisation_id: "019a0915-a8c0-7000-8000-000000000001",
    }
    expect(isValidPlatformContextResolutionResponse(generic)).toBe(true)
    expect(
      isValidPlatformContextResolutionResponse({
        ...generic,
        organisation_id: undefined,
        organisation_type: "ORGANISATION",
      }),
    ).toBe(false)
  })

  it("refuses a context CP resolved for a different organisation", async () => {
    const resolvePlatformContext = vi.fn().mockResolvedValue({
      context_id: "0199a1b2-c3d4-7e8f-9a0b-1c2d3e4f5a6b",
      tenant_id: "tn_1",
      resolved_at: "2026-09-01T10:00:00Z",
      expires_at: "2026-09-01T10:01:00Z",
      organisation_id: "canon-org-2",
    })
    const verifier = new ControlPlaneWorkloadTenantVerifier(
      fakeTokenProvider(),
      fakeControlPlaneClient(resolvePlatformContext),
    )
    await expect(
      verifier.verifyOrganisationTenant("tn_1", "canon-org-1", "corr-1"),
    ).rejects.toBeInstanceOf(TenantAttestationError)
  })

  it("returns the attesting CP context when the Control Plane attests the asserted tenant", async () => {
    const resolvePlatformContext = vi.fn().mockResolvedValue({
      context_id: "0199a1b2-c3d4-7e8f-9a0b-1c2d3e4f5a6b",
      tenant_id: "tn_1",
      organisation_id: "canon-org-1",
      resolved_at: "2026-09-01T10:00:00Z",
    })
    const verifier = new ControlPlaneWorkloadTenantVerifier(
      fakeTokenProvider(),
      fakeControlPlaneClient(resolvePlatformContext),
    )

    await expect(
      verifier.verifyOrganisationTenant("tn_1", "canon-org-1", "corr-1"),
    ).resolves.toEqual({ contextId: "0199a1b2-c3d4-7e8f-9a0b-1c2d3e4f5a6b", expiresAt: undefined })
    expect(resolvePlatformContext).toHaveBeenCalledWith(
      "tn_1",
      "canon-org-1",
      "workload-token",
      "corr-1",
      undefined,
      undefined,
    )
  })

  it.each([
    ["2026-11-29T10:00:00+02:00", "expired"],
    ["2026-11-29T07:59:59Z", "expired"],
    ["", "invalid expiry"],
    ["invalid", "invalid expiry"],
    ["2026-11-29T09:00:00", "invalid expiry"],
    ["2026-11-29T24:00:00Z", "invalid expiry"],
    ["2027-02-30T10:00:00Z", "invalid expiry"],
  ])("refuses CP lease %j (%s)", async (expiry, reason) => {
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-29T08:00:00Z"))
    const resolve = vi.fn().mockResolvedValue({
      context_id: "ctx",
      tenant_id: "tn_1",
      organisation_id: "canon-org-1",
      expires_at: expiry,
    })
    const verifier = new ControlPlaneWorkloadTenantVerifier(
      fakeTokenProvider(),
      fakeControlPlaneClient(resolve),
    )
    try {
      await expect(
        verifier.verifyOrganisationTenant("tn_1", "canon-org-1", "corr-1"),
      ).rejects.toThrow(reason)
    } finally {
      now.mockRestore()
    }
  })

  it("throws TenantAttestationError when the Control Plane echoes a different tenant_id", async () => {
    const resolvePlatformContext = vi.fn().mockResolvedValue({
      context_id: "0199a1b2-c3d4-7e8f-9a0b-1c2d3e4f5a6b",
      tenant_id: "tn_someone_else",
      resolved_at: "2026-09-01T10:00:00Z",
    })
    const verifier = new ControlPlaneWorkloadTenantVerifier(
      fakeTokenProvider(),
      fakeControlPlaneClient(resolvePlatformContext),
    )

    await expect(
      verifier.verifyOrganisationTenant("tn_1", "canon-org-1", "corr-1"),
    ).rejects.toThrow(TenantAttestationError)
  })

  it("propagates a Control Plane rejection rather than treating it as attested", async () => {
    const resolvePlatformContext = vi.fn().mockRejectedValue(new Error("not found"))
    const verifier = new ControlPlaneWorkloadTenantVerifier(
      fakeTokenProvider(),
      fakeControlPlaneClient(resolvePlatformContext),
    )

    await expect(
      verifier.verifyOrganisationTenant("tn_1", "canon-org-1", "corr-1"),
    ).rejects.toThrow("not found")
  })
  it("refuses a missing organisation echo even when the tenant agrees", async () => {
    const resolve = vi.fn().mockResolvedValue({ context_id: "ctx", tenant_id: "tn_1" })
    const verifier = new ControlPlaneWorkloadTenantVerifier(
      fakeTokenProvider(),
      fakeControlPlaneClient(resolve),
    )
    await expect(
      verifier.verifyOrganisationTenant("tn_1", "canon-org-1", "corr-1"),
    ).rejects.toBeInstanceOf(TenantAttestationError)
  })

  it.each(["UG", "ZA"])(
    "passes %s selection to CP and returns its canonical Market",
    async (country) => {
      const resolve = vi.fn().mockResolvedValue({
        context_id: "ctx",
        tenant_id: "tn_1",
        organisation_id: "canon-org-1",
        country_code: country,
        market_id: "market_from_cp",
        currency_code: country === "UG" ? "UGX" : "ZAR",
      })
      const verifier = new ControlPlaneWorkloadTenantVerifier(
        fakeTokenProvider(),
        fakeControlPlaneClient(resolve),
      )
      await expect(
        verifier.verifyOrganisationTenant("tn_1", "canon-org-1", "corr-1", country),
      ).resolves.toMatchObject({ marketId: "market_from_cp", countryCode: country })
      expect(resolve).toHaveBeenCalledWith(
        "tn_1",
        "canon-org-1",
        "workload-token",
        "corr-1",
        undefined,
        country,
      )
      for (const change of [
        { country_code: "KE" },
        { market_id: undefined },
        { currency_code: undefined },
      ]) {
        resolve.mockResolvedValueOnce({
          context_id: "ctx",
          tenant_id: "tn_1",
          organisation_id: "canon-org-1",
          country_code: country,
          market_id: "market_from_cp",
          currency_code: "ZAR",
          ...change,
        })
        await expect(
          verifier.verifyOrganisationTenant("tn_1", "canon-org-1", "corr-1", country),
        ).rejects.toBeInstanceOf(TenantAttestationError)
      }
    },
  )
})

describe("getWorkloadTenantVerifier", () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    resetWorkloadTenantVerifierForTests()
  })

  it("stays disabled (null) unless the workload client secret and IAM token URL are configured", () => {
    expect(getWorkloadTenantVerifier()).toBeNull()
  })

  it("stays disabled when the Control Plane base URL is not configured", () => {
    vi.stubEnv("BAOBAB_IAM_WORKLOAD_TOKEN_URL", "https://iam.example.test/token")
    vi.stubEnv("BAOBAB_IAM_WORKLOAD_CLIENT_SECRET", "secret-1")
    expect(getWorkloadTenantVerifier()).toBeNull()
  })

  it("builds a verifier once every required setting is configured", () => {
    vi.stubEnv("BAOBAB_CONTROL_PLANE_BASE_URL", "https://control-plane.example.test")
    vi.stubEnv("BAOBAB_IAM_WORKLOAD_TOKEN_URL", "https://iam.example.test/token")
    vi.stubEnv("BAOBAB_IAM_WORKLOAD_CLIENT_SECRET", "secret-1")

    const verifier = getWorkloadTenantVerifier()
    expect(verifier).not.toBeNull()
    expect(getWorkloadTenantVerifier()).toBe(verifier)
  })
})
