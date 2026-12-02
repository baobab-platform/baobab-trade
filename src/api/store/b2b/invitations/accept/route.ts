// Gate ZB-04 — accept a buyer organisation invitation.
// Authenticated customer presents invitation_token; membership moves INVITED → ACTIVE.
// Customer and canonical Principal identifiers remain distinct.
import { createHash } from "node:crypto"
import type { AuthenticatedMedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { MedusaError, Modules } from "@medusajs/framework/utils"
import { principalIdFromAuthContext } from "../../../../../baobab/b2b/onboarding-policy"
import { requireLegacyTenantOrganisation } from "../../../../../baobab/b2b/legacy-tenant-scope"
import { B2B_MODULE } from "../../../../../modules/b2b"
import type B2BModuleService from "../../../../../modules/b2b/service"

type AcceptBody = {
  invitation_token?: unknown
}

export const POST = async (req: AuthenticatedMedusaRequest<AcceptBody>, res: MedusaResponse) => {
  const customerId = req.auth_context.actor_id
  if (!customerId) {
    throw new MedusaError(MedusaError.Types.UNAUTHORIZED, "customer authentication is required")
  }
  const principalId = principalIdFromAuthContext(req.auth_context)
  if (!principalId) {
    throw new MedusaError(
      MedusaError.Types.FORBIDDEN,
      "canonical Principal mapping is required before accepting an organisation invitation",
    )
  }

  const token = req.body?.invitation_token
  if (typeof token !== "string" || token.trim() === "") {
    throw new MedusaError(MedusaError.Types.INVALID_DATA, "invitation_token is required")
  }

  const tokenHash = createHash("sha256").update(token.trim()).digest("hex")
  const b2b = req.scope.resolve<B2BModuleService>(B2B_MODULE)

  const matches = await b2b.listBuyerMemberships({
    invitation_token_hash: tokenHash,
    status: "INVITED",
  })
  if (matches.length !== 1) {
    throw new MedusaError(MedusaError.Types.NOT_FOUND, "invitation is invalid or already used")
  }
  const membership = matches[0]

  const customerService = req.scope.resolve<{
    retrieveCustomer(id: string): Promise<{ email?: string | null }>
  }>(Modules.CUSTOMER)
  const customer = await customerService.retrieveCustomer(customerId)
  if (
    !customer.email ||
    !membership.invited_email ||
    customer.email.trim().toLowerCase() !== membership.invited_email.trim().toLowerCase()
  ) {
    throw new MedusaError(MedusaError.Types.NOT_FOUND, "invitation is invalid or already used")
  }

  // ADR-0031 requires a bounded 48-hour token, not optional expiry.
  // Null, malformed and already-expired leases must all fail closed.
  const expiry = membership.invitation_expires_at
    ? new Date(membership.invitation_expires_at).getTime()
    : Number.NaN
  const remainingMs = expiry - Date.now()
  if (!Number.isFinite(expiry) || remainingMs <= 0 ||
      remainingMs > 48 * 60 * 60 * 1000) {
    throw new MedusaError(MedusaError.Types.NOT_ALLOWED, "invitation has expired or is invalid")
  }

  const existing = await b2b.listBuyerMemberships({
    organisation_id: membership.organisation_id,
    customer_id: customerId,
  })
  const duplicate = existing.some(
    (candidate) =>
      candidate.id !== membership.id &&
      (candidate.status === "ACTIVE" || candidate.status === "INVITED"),
  )
  if (duplicate) {
    throw new MedusaError(
      MedusaError.Types.NOT_ALLOWED,
      "this customer already has a membership in this buyer organisation",
    )
  }

  const organisation = await requireLegacyTenantOrganisation(b2b, membership.organisation_id)
  if (organisation.status !== "ACTIVE") {
    throw new MedusaError(
      MedusaError.Types.NOT_ALLOWED,
      "invitations can only be accepted for an ACTIVE organisation",
    )
  }

  const updated = await b2b.updateBuyerMemberships({
    id: membership.id,
    customer_id: customerId,
    principal_id: principalId,
    status: "ACTIVE",
    invitation_accepted_at: new Date(),
    invitation_token_hash: null,
    invitation_expires_at: null,
    effective_from: new Date(),
  })

  res.status(200).json({
    membership: {
      id: updated.id,
      status: updated.status,
      organisation_id: updated.organisation_id,
      customer_id: updated.customer_id,
    },
    organisation: {
      id: organisation.id,
      legal_name: organisation.legal_name,
      status: organisation.status,
    },
  })
}
