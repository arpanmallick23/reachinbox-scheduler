import { EmailStatus } from '@prisma/client';

const ALLOWED_TRANSITIONS: Record<EmailStatus, EmailStatus[]> = {
  [EmailStatus.SCHEDULED]: [EmailStatus.PROCESSING],
  [EmailStatus.PROCESSING]: [EmailStatus.SCHEDULED, EmailStatus.SENT, EmailStatus.FAILED],
  [EmailStatus.SENT]: [],
  [EmailStatus.FAILED]: [],
};

export function canTransitionEmailStatus(current: EmailStatus, target: EmailStatus): boolean {
  return ALLOWED_TRANSITIONS[current]?.includes(target) ?? false;
}

export function assertValidTransition(current: EmailStatus, target: EmailStatus): void {
  if (!canTransitionEmailStatus(current, target)) {
    throw new Error(`Invalid email status transition from ${current} to ${target}`);
  }
}
