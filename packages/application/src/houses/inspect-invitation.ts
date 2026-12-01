import type {
  InspectInvitationRequest,
  InvitationInspectionDependencies,
  InvitationPreview,
} from '@between-moves/domain';

export function inspectInvitation(
  request: InspectInvitationRequest,
  dependencies: InvitationInspectionDependencies,
): Promise<InvitationPreview | null> {
  const tokenDigestHex = dependencies.tokens.digest(request.token);
  if (tokenDigestHex === null) return Promise.resolve(null);
  return dependencies.invitations.inspect({
    tokenDigestHex,
    inspectedAt: dependencies.clock.now(),
  });
}
