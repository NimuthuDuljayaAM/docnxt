// Appointments that currently take up a place in a session:
// confirmed ones, plus holds that have not expired yet
export function activeAppointmentFilter(now: Date = new Date()) {
  return {
    OR: [
      {
        status: {
          in: ['BOOKED', 'COMPLETED', 'NO_SHOW'] as ('BOOKED' | 'COMPLETED' | 'NO_SHOW')[],
        },
      },
      { status: 'PENDING' as const, holdExpiresAt: { gt: now } },
    ],
  };
}